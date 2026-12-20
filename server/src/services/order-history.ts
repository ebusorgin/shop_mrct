/**
 * Импорт истории заказов магазинов из сохранённой Google-таблицы «Микс Маркт Гастро».
 *
 * Лист — день доставки: дата берётся из названия листа (DD.MM), год — из строки
 * «Доставка DD.MM.YYYY». Колонки после «Min Заказ» подписаны кодами магазинов
 * (103, Mix 38103); служебные колонки (Сумма, Столбец 1, предзак, 109+) пропускаются.
 * Количество в клетке — в единице из колонки «Ед-ца изм-я» строки листа:
 * кг/л переводятся в упаковки по весу/объёму фасовки, «порц»/«уп» — уже упаковки,
 * «шт» — по числу штук в упаковке. Остаток дроби округляется вверх: позиция
 * заказа хранится в целых упаковках.
 */
import { config } from '../config';
import { compareAndImport, type ImportOptions } from './order-comparison';
import { pool, tx } from '../db';
import { ApiError } from '../http';
import { savedGoogleSheet, summaryStart, type GoogleSheetTab } from './google-sheet';

type SheetIssue = { date: string; row: number; reason: string };

export interface OrderHistoryResult {
  comparison?: Awaited<ReturnType<typeof compareAndImport>> & { issues: SheetIssue[] };
  from: string | null;
  to: string | null;
  dates: number;
  orders: number;
  positions: number;
  /** Клеток с дробным количеством — округлены вверх до целых упаковок. */
  rounded: number;
  /** Листы, которые не удалось прочитать (без даты, копии, дубли). */
  skipped: string[];
}

/** Пометка прежних запусков импорта: у новых заказов комментария нет. */
const IMPORT_COMMENT = 'Импорт из Google-таблицы';

/** Дата доставки: DD.MM из названия листа, год — из строки «Доставка …». */
function tabDate(tab: GoogleSheetTab): string | null {
  const name = tab.name.trim().match(/^(\d{1,2})[.,/](\d{1,2})$/);
  if (!name) return null;
  const title = (tab.rows[0] ?? []).join(' ');
  const delivery = title.match(/доставка\s*(\d{1,2})[.\-/](\d{1,2})[.\-/](\d{2,4})/i);
  if (!delivery) return null;

  let year = Number(delivery[3]);
  if (year < 100) year += 2000;
  const day = Number(name[1]);
  const month = Number(name[2]);
  if (month < 1 || month > 12 || day < 1) return null;
  const date = new Date(Date.UTC(year, month - 1, day));
  if (date.getUTCMonth() !== month - 1 || date.getUTCDate() !== day) return null;

  return `${year}-${String(month).padStart(2, '0')}-${String(day).padStart(2, '0')}`;
}

function storeColumns(
  tab: GoogleSheetTab,
  header: { row: number; minCol: number },
  storesById: Map<number, number>,
  storesByCode: Map<string, number>
): { col: number; storeId: number }[] {
  const headers = tab.rows[header.row];
  const columns: { col: number; storeId: number }[] = [];
  for (let col = header.minCol + 1; col < tab.width; col++) {
    const label = (headers[col] ?? '').trim();
    const match = label.match(/^(?:mix\s*)?(\d{3,})$/i);
    if (!match) continue;
    const storeId = storesById.get(Number(match[1])) ?? storesByCode.get(`Mix ${match[1]}`);
    if (storeId) columns.push({ col, storeId });
  }
  return columns;
}

function headerOf(tab: GoogleSheetTab): { row: number; minCol: number; unitCol: number | null } | null {
  for (let row = 0; row < Math.min(10, tab.rows.length); row++) {
    const headers = tab.rows[row];
    const minCol = headers.findIndex((value) => /min\.?\s*заказ/i.test(value ?? ''));
    if (minCol < 0) continue;
    if ((headers[minCol] ?? '').trim().length > 24) continue;
    let unitCol: number | null = null;
    for (let col = 0; col < minCol; col++) {
      if (/ед[.\s-]*ца\s*изм|изм-я/i.test(headers[col] ?? '')) unitCol = col;
    }
    return { row, minCol, unitCol };
  }
  return null;
}

/** Количество из клетки: пусто, «не нужен», «0» и мусор — пропускаются. */
function parseAmount(value: string | undefined): number | null {
  const compact = (value ?? '').trim().toLowerCase().replace(/\s+/g, '').replace(',', '.');
  if (!compact || /^(не\s*нужен|не\s*нужно|не\s*надо|нет|-|—)$/.test(compact)) return null;
  const match = compact.match(/^(\d+(?:\.\d+)?)/);
  if (!match) return null;
  const amount = Number(match[1]);
  return Number.isFinite(amount) && amount > 0 ? amount : null;
}

/** Только явный ноль снимает позицию. Числового префикса для замены заказа недостаточно. */
function parsePilotAmount(input: string): number | null {
  if (/^0+([.,]0+)?$/.test(input)) return 0;
  if (!/^\d+([.,]\d+)?$/.test(input)) return null;
  const amount = Number(input.replace(',', '.'));
  return Number.isFinite(amount) && amount > 0 ? amount : null;
}

/** Фасовка для пересчёта клетки листа в количество упаковок. */
interface PackagingQty {
  qtyBase: number;
  priceBasis: string;
  dimension: string | null;
  available: boolean;
}

/**
 * Клетка листа — количество в единице строки «Ед-ца изм-я»: «кг»/«л» переводим
 * по весу/объёму фасовки, «порц»/«уп» — уже упаковки, «шт» — по числу штук.
 * Если единица в листе не указана — прежнее правило по базе цены фасовки.
 */
function toPackQty(
  amount: number,
  packaging: PackagingQty | undefined,
  sheetUnit: string
): number | null {
  const spelling = (sheetUnit ?? '').toLowerCase().replace(/\s+/g, '');
  const unit = config.pilot ? spelling.replace(/\.$/,'') : spelling;
  const qtyBase = packaging && packaging.qtyBase > 0 ? packaging.qtyBase : 0;

  const byPack = config.pilot
    ? /^(порц|порци|порция|порции|порций|уп|упак|упаковка|упаковки|упаковок)$/
    : /^(порц|порци|порция|порции|уп|упак|упаковка|упаковки|упак\.)/;
  if (byPack.test(unit)) return amount;
  if (/^(шт|штук|штука|штуки|шт\.)$/.test(unit)) {
    return qtyBase > 0 && packaging?.dimension === 'count' ? amount / qtyBase : amount;
  }
  if (qtyBase > 0) {
    if (/^(кг|kg)$/.test(unit) && packaging?.dimension === 'mass') return (amount * 1000) / qtyBase;
    if (/^(г|гр|g|гр\.)$/.test(unit) && packaging?.dimension === 'mass') return amount / qtyBase;
    if (/^(л|l)$/.test(unit) && packaging?.dimension === 'volume') return (amount * 1000) / qtyBase;
    if (/^(мл|ml)$/.test(unit) && packaging?.dimension === 'volume') return amount / qtyBase;
  }

  if (config.pilot && spelling) return null;
  if (!packaging || !(packaging.qtyBase > 0)) return amount;
  if (packaging.priceBasis === 'portion') return amount;
  if (packaging.dimension === 'count') return amount / packaging.qtyBase;
  return (amount * 1000) / packaging.qtyBase;
}

interface PendingOrder {
  cells: import('./order-version').SourceCell[];
  storeId: number;
  date: string;
  items: Map<number, number>;
  invalid: Set<number>;
}

export async function importOrderHistory(onlyDates?: string[], options: ImportOptions = {}): Promise<OrderHistoryResult> {
  const sheet = await savedGoogleSheet();
  if (!sheet) {
    throw new ApiError(400, 'Google-таблица ещё не скачана — сначала нажмите «Синхронизировать»');
  }
  // Без списка дат перестраивается вся история; список — точечно перечитать один день.
  const only = onlyDates?.length ? new Set(onlyDates) : null;

  const [{ rows: stores }, { rows: packagings }] = await Promise.all([
    pool.query<{ id: number; code: string }>('select id, code from stores'),
    pool.query<PackagingQty & { id:number }>(
      `select pk.id, pk.qty_base::float8 as "qtyBase",
              pk.price_basis as "priceBasis", u.dimension, pk.is_active and not pk.archived available
         from product_skus pk
         join products p on p.id = pk.product_id
         join units u on u.id = p.unit_id`
    ),
  ]);
  const storesById = new Map(stores.map((store) => [store.id, store.id]));
  const storesByCode = new Map(stores.map((store) => [store.code, store.id]));
  const packagingQty = new Map<number, PackagingQty>(
    packagings.map((packaging) => [packaging.id, packaging])
  );

  const tabsByDate = new Map<string, GoogleSheetTab>();
  const skipped: string[] = [];
  for (const tab of sheet.tabs) {
    if (/копия/i.test(tab.name)) {
      skipped.push(tab.name);
      continue;
    }
    const date = tabDate(tab);
    if (!date) {
      skipped.push(tab.name);
      continue;
    }
    if (tabsByDate.has(date)) {
      skipped.push(tab.name);
      continue;
    }
    tabsByDate.set(date, tab);
  }

  const pending = new Map<string, PendingOrder>();
  const issues: SheetIssue[] = [];
  let rounded = 0;
  for (const [date, tab] of tabsByDate) {
    if (only && !only.has(date)) continue;
    const header = headerOf(tab);
    if (!header) {
      skipped.push(tab.name);
      continue;
    }
    const columns = storeColumns(tab, header, storesById, storesByCode);
    if (!columns.length) {
      skipped.push(tab.name);
      continue;
    }
    const end = Math.max(summaryStart(tab.rows), header.row + 1);
    for (let row = header.row + 1; row < end; row++) {
      const packagingId = tab.links[row];
      if (packagingId == null || !packagingQty.has(packagingId)) {
        if (config.pilot && columns.some(({ col }) => String(tab.rows[row]?.[col] ?? '').trim()))
          issues.push({ date, row: row + 1, reason: 'Нет привязки к фасовке' });
        continue;
      }
      const packaging = packagingQty.get(packagingId);
      const sheetUnit = header.unitCol == null ? '' : tab.rows[row]?.[header.unitCol] ?? '';
      for (const { col, storeId } of columns) {
        const input = String(tab.rows[row]?.[col] ?? '').trim();
        if (!input) continue;
        const amount = config.pilot ? parsePilotAmount(input) : parseAmount(input);
        const key = `${storeId}|${date}`;
        let order = pending.get(key);
        if (!order) {
          order = { storeId, date, items: new Map(), cells: [], invalid: new Set() };
          pending.set(key, order);
        }
        if (amount == null) {
          if (config.pilot) {
            order.invalid.add(packagingId);
            const reason = /^[-−]\d/.test(input) ? 'Отрицательное количество' : 'Не распознано количество';
            issues.push({ date, row: row + 1, reason: `${reason} (магазин №${storeId})` });
          }
          continue;
        }
        if (config.pilot && amount > 0 && !packaging?.available) {
          order.invalid.add(packagingId);
          issues.push({date,row:row+1,reason:`Фасовка №${packagingId} недоступна для заказа (магазин №${storeId})`});
          continue;
        }
        const packs = toPackQty(amount, packaging, sheetUnit);
        if (packs==null) {
          order.invalid.add(packagingId);
          issues.push({date,row:row+1,reason:`Проверьте единицу «${sheetUnit}» для фасовки №${packagingId} (магазин №${storeId})`});
          continue;
        }
        const roundedQty = amount === 0 ? 0 : Math.max(1, Math.ceil(packs - 1e-9));
        const qty = config.pilot ? roundedQty : Math.min(999, roundedQty);
        const total = (order.items.get(packagingId) ?? 0) + qty;
        if (config.pilot && (!Number.isSafeInteger(total) || total > 999)) {
          order.invalid.add(packagingId);
          issues.push({ date, row: row + 1, reason: `Больше 999 упаковок одной фасовки (магазин №${storeId})` });
          continue;
        }
        order.cells.push({ packagingId, row: row + 1, unit: sheetUnit, value: amount, packs, rounding: qty - packs });
        order.items.set(packagingId, total);
      }
    }
  }

  // Фасовка может занимать несколько строк. Частичная сумма затёрла бы прежнее количество.
  for (const order of pending.values()) {
    if (!order.invalid.size) continue;
    for (const id of order.invalid) order.items.delete(id);
    order.cells = order.cells.filter(cell => !order.invalid.has(cell.packagingId));
  }
  const orders = [...pending.values()].filter((order) => order.items.size > 0);
  let positions = 0;
  for (const order of orders) {
    positions += order.items.size;
    for (const cell of order.cells) if (Math.abs(cell.rounding) > 1e-6) rounded++;
    if (!config.pilot) {
      for (const [packagingId, qty] of order.items) order.items.set(packagingId, Math.min(999, qty));
    }
  }

  const comparison = config.pilot ? { ...await compareAndImport(orders, options), issues } : undefined;
  if (!config.pilot) await tx(async (client) => {
    for (const order of orders) {
      const { rows } = await client.query<{ id: number }>(
        `insert into store_orders (store_id, delivery_date, comment)
         values ($1, $2, '')
         on conflict (store_id, delivery_date) do update
            set comment = case when store_orders.comment = $3 then '' else store_orders.comment end,
                updated_at = now()
          returning id`,
        [order.storeId, order.date, IMPORT_COMMENT]
      );
      const orderId = rows[0].id;
      await client.query('delete from store_order_items where order_id = $1', [orderId]);
      await client.query(
        `insert into store_order_items (order_id, packaging_id, qty)
         select $1, item.packaging_id, item.qty
           from unnest($2::int[], $3::int[]) as item(packaging_id, qty)`,
        [orderId, [...order.items.keys()], [...order.items.values()]]
      );
    }
  });

  const dates = [...new Set(orders.map((order) => order.date))].sort();
  return {
    comparison,
    from: dates[0] ?? null,
    to: dates[dates.length - 1] ?? null,
    dates: dates.length,
    orders: orders.length,
    positions,
    rounded,
    skipped,
  };
}
