/**
 * Словарь принятых строк поставщика.
 *
 * Человек уже проверил строку накладной и провёл приход — значит, напечатанное название
 * у этого поставщика однозначно ведёт к товару склада, а пересчёт «упаковка → г/мл/шт»
 * верен. Следующие накладные того же поставщика узнают строку по шифре или названию и
 * не просят проверять её повторно. Если фасовка в новом документе другая — доверие
 * снимается: молча подменять цифры нельзя.
 */
import type { PoolClient } from 'pg';
import { pool } from '../db';

/** Фасовка в базовых единицах склада. */
export interface Pack {
  code: string;
  per: number;
}

export interface SupplierMemoryEntry {
  alias: string;
  aliasRaw: string;
  supplierCode: string | null;
  productId: number;
  name: string;
  unitCode: string;
  docUnit: string | null;
  countAs: 'contents' | 'pieces' | null;
  /** Фасовка одной упаковки в базовых единицах (г/мл/шт). */
  packQty: number | null;
  packUnit: string | null;
  baseUnit: string | null;
  vatRate: number | null;
  postedCount: number;
}

export interface SupplierMemory {
  byAlias: Map<string, SupplierMemoryEntry>;
  byCode: Map<string, SupplierMemoryEntry>;
}

/** Запомненная фасовка строки или null, если её не сохраняли. */
export function memoryPack(entry: SupplierMemoryEntry): Pack | null {
  if (entry.countAs !== 'contents' || entry.packQty == null || entry.packQty <= 0) return null;
  const code = entry.packUnit || entry.baseUnit;
  return code ? { code, per: entry.packQty } : null;
}

/** Одна и та же фасовка (единица и размер) с допуском на округление количества. */
export function samePack(a: Pack | null, b: Pack | null): boolean {
  if (!a || !b) return false;
  if (a.code !== b.code) return false;
  return Math.abs(a.per - b.per) <= Math.max(0.001, Math.max(a.per, b.per) * 0.001);
}

export interface MemoryTrust {
  /** Подставить запомненную интерпретацию строки в расчёт. */
  applyMemory: boolean;
  /** Строка проверена ранее — замечаний и «проверьте» не показываем. */
  trusted: boolean;
  /** Фасовка из памяти расходится с документом — доверия нет, показать разницу. */
  mismatch: { remembered: Pack; printed: Pack } | null;
}

/**
 * Правило доверия к запомненной строке.
 *  - Весовая строка (кг/г/л/мл) ничего не пересчитывает — товар и единица проверены;
 *  - предложенная сейчас фасовка совпала с запомненной (или модель её не предложила) — доверяем;
 *  - фасовка другая — не доверяем и подсвечиваем разницу;
 *  - единица документа не совпадает с размерностью товара (кг против штук и т.п.) — проверять нужно;
 *  - интерпретации в памяти нет, а модель сейчас предлагает пересчёт — проверять нужно.
 */
export function decideMemoryTrust(
  entry: SupplierMemoryEntry,
  printedPack: Pack | null,
  weightLine: boolean,
  unitCompatible = true
): MemoryTrust {
  if (!unitCompatible) return { applyMemory: false, trusted: false, mismatch: null };
  const remembered = memoryPack(entry);
  if (weightLine) return { applyMemory: false, trusted: true, mismatch: null };
  if (remembered && printedPack) {
    return samePack(remembered, printedPack)
      ? { applyMemory: true, trusted: true, mismatch: null }
      : { applyMemory: false, trusted: false, mismatch: { remembered, printed: printedPack } };
  }
  if (remembered) return { applyMemory: true, trusted: true, mismatch: null };
  return { applyMemory: false, trusted: !printedPack, mismatch: null };
}

/** Вход одинаков для всех поставщиков: один товар, единица и фасовка — можно применять без продавца. */
function sameMeaning(a: SupplierMemoryEntry, b: SupplierMemoryEntry): boolean {
  return (
    a.productId === b.productId &&
    a.unitCode === b.unitCode &&
    a.countAs === b.countAs &&
    (a.packQty ?? null) === (b.packQty ?? null) &&
    (a.packUnit ?? '') === (b.packUnit ?? '')
  );
}

/**
 * Добавить только однозначные значения: если название/шифра во всей памяти ведут
 * к одному товару и одной фасовке. Конфликт между поставщиками — не угадываем.
 */
function addUnambiguous(
  map: Map<string, SupplierMemoryEntry>,
  conflicts: Set<string>,
  key: string,
  entry: SupplierMemoryEntry
): void {
  if (conflicts.has(key)) return; // однажды разошлись — больше не угадываем
  const cur = map.get(key);
  if (!cur) {
    map.set(key, entry);
    return;
  }
  if (!sameMeaning(cur, entry)) {
    map.delete(key);
    conflicts.add(key);
  }
}

/**
 * Память строк поставщика по его названию или PIB (реквизиты берём из шапки документа).
 * Если поставщик не распознан (бланк OT с нашим производством в Otprema), берём глобальную
 * память, но только по однозначным записям — иначе строка снова попадёт на проверку.
 */
export async function loadSupplierMemory(
  supplier: string | null | undefined,
  supplierPib?: string | null,
  client?: PoolClient
): Promise<SupplierMemory> {
  const name = String(supplier ?? '').trim();
  const pib = String(supplierPib ?? '').replace(/\D+/g, '');
  const bySupplier = Boolean(name || pib);
  const out: SupplierMemory = { byAlias: new Map(), byCode: new Map() };
  const q = client ?? pool;
  const { rows } = await q.query(
    `select m.alias, m.alias_raw as "aliasRaw", lower(btrim(m.supplier_code)) as "supplierCode",
            m.product_id as "productId", p.name, u.code as "unitCode",
            m.doc_unit as "docUnit", m.count_as as "countAs",
            m.pack_qty::float8 as "packQty", m.pack_unit as "packUnit", m.base_unit as "baseUnit",
            m.vat_rate::float8 as "vatRate", m.posted_count as "postedCount"
       from supplier_line_memory m
       join suppliers s on s.id = m.supplier_id
       join materials p on p.id = m.product_id
       join units u on u.id = p.unit_id
      ${bySupplier ? `where ($1 <> '' and lower(btrim(s.name)) = lower(btrim($1)))
                        or ($2 <> '' and regexp_replace(coalesce(s.pib, ''), '\\D', '', 'g') = $2)` : ''}`,
    bySupplier ? [name, pib] : []
  );
  const aliasConflicts = new Set<string>();
  const codeConflicts = new Set<string>();
  for (const r of rows) {
    const entry: SupplierMemoryEntry = {
      alias: String(r.alias),
      aliasRaw: String(r.aliasRaw ?? ''),
      supplierCode: r.supplierCode ? String(r.supplierCode) : null,
      productId: Number(r.productId),
      name: String(r.name),
      unitCode: String(r.unitCode),
      docUnit: r.docUnit ? String(r.docUnit) : null,
      countAs: r.countAs === 'contents' || r.countAs === 'pieces' ? r.countAs : null,
      packQty: r.packQty == null ? null : Number(r.packQty),
      packUnit: r.packUnit ? String(r.packUnit) : null,
      baseUnit: r.baseUnit ? String(r.baseUnit) : null,
      vatRate: r.vatRate == null ? null : Number(r.vatRate),
      postedCount: Number(r.postedCount ?? 0),
    };
    if (bySupplier) {
      out.byAlias.set(entry.alias, entry);
      if (entry.supplierCode) out.byCode.set(entry.supplierCode, entry);
    } else {
      addUnambiguous(out.byAlias, aliasConflicts, entry.alias, entry);
      if (entry.supplierCode) addUnambiguous(out.byCode, codeConflicts, entry.supplierCode, entry);
    }
  }
  return out;
}

/** Строка, которую человек только что принял: её и запоминаем. */
export interface AcceptedLine {
  /** Нормализованное напечатанное название (ключ словаря). */
  alias: string;
  aliasRaw: string;
  supplierCode?: string | null;
  productId: number;
  countAs?: 'contents' | 'pieces' | null;
  /** Фасовка одной упаковки в базовых единицах. */
  packQty?: number | null;
  packUnit?: string | null;
  baseUnit?: string | null;
  docUnit?: string | null;
  vatRate?: number | null;
}

/**
 * Запомнить принятые строки. Повторное принятие увеличивает счётчик и обновляет
 * интерпретацию: если фасовку в этот раз не подтвердили, сохранённое значение
 * затирается, чтобы не применять устаревшее правило молча.
 */
export async function rememberSupplierLines(
  client: PoolClient,
  supplierId: number,
  actorId: number | null,
  lines: AcceptedLine[]
): Promise<void> {
  const byAlias = new Map<string, AcceptedLine>();
  for (const l of lines) {
    if (l.alias && Number.isInteger(l.productId)) byAlias.set(l.alias, l);
  }
  for (const l of byAlias.values()) {
    await client.query(
      `insert into supplier_line_memory
         (supplier_id, alias, alias_raw, supplier_code, product_id, unit_code,
          doc_unit, count_as, pack_qty, pack_unit, base_unit, vat_rate, last_posted_by)
       select $1, $2, $3, nullif(btrim($4), ''), $5, u.code,
              nullif(btrim($6), ''), $7, $8, nullif(btrim($9), ''), nullif(btrim($10), ''), $11, $12
         from materials m join units u on u.id = m.unit_id
        where m.id = $5
       on conflict (supplier_id, alias) do update
          set alias_raw = excluded.alias_raw,
              supplier_code = excluded.supplier_code,
              product_id = excluded.product_id,
              unit_code = excluded.unit_code,
              doc_unit = excluded.doc_unit,
              count_as = excluded.count_as,
              pack_qty = excluded.pack_qty,
              pack_unit = excluded.pack_unit,
              base_unit = excluded.base_unit,
              vat_rate = coalesce(excluded.vat_rate, supplier_line_memory.vat_rate),
              posted_count = supplier_line_memory.posted_count + 1,
              last_posted_at = now(),
              last_posted_by = excluded.last_posted_by`,
      [
        supplierId,
        l.alias,
        String(l.aliasRaw ?? '').slice(0, 300),
        l.supplierCode ?? '',
        l.productId,
        l.docUnit ?? '',
        l.countAs ?? null,
        l.packQty ?? null,
        l.packUnit ?? '',
        l.baseUnit ?? '',
        l.vatRate ?? null,
        actorId,
      ]
    );
  }
}
