/**
 * Аналитика раздела «Поставщики» — только чтение.
 *
 * Источники: проведённые (не отменённые) накладные `waybills` + строки `waybill_items`,
 * справочник `suppliers`, фото-архив `supplier_invoices`, словарь поставщика
 * (`supplier_line_memory`, `supplier_item_codes`). Склад и движения не трогаются:
 * `supplier_invoices` — документы, а не приход.
 */
import { pool } from '../db';
import { ApiError } from '../http';

export type SupplierKind = 'external' | 'own';
export type InsightSeverity = 'info' | 'warn' | 'risk';

export interface SupplierRequisites {
  address: string | null;
  pib: string | null;
  mb: string | null;
  accounts: string[];
  gln: string | null;
  contact: string | null;
  phone: string | null;
  email: string | null;
  filled: { pib: boolean; mb: boolean; accounts: boolean; gln: boolean; contact: boolean };
}

export interface SupplierTopMaterial {
  materialId: number;
  name: string;
  /** Единица отображения: кг / л / шт. */
  unit: string;
  category: string;
  /** Количество в единице отображения (кг/л/шт). */
  qty: number;
  net: number;
  /** Цена за единицу отображения. */
  price: number;
  prevPrice: number | null;
  priceDeltaPct: number | null;
  sharePct: number;
}

export interface SupplierDoc {
  number: string;
  date: string;
  net: number;
  gross: number;
  status: string;
}

export interface SupplierPhotoInvoice {
  id: number;
  number: string;
  date: string;
  gross: number | null;
  sourceFile: string | null;
}

export interface SupplierRow {
  id: number | null;
  code: string | null;
  name: string;
  kind: SupplierKind;
  requisites: SupplierRequisites;
  docs: number;
  net: number;
  sharePct: number;
  avgCheck: number | null;
  first: string | null;
  last: string | null;
  daysSince: number | null;
  intervalDays: number | null;
  months: number[];
  trendPct: number | null;
  categories: string[];
  materials: number;
  topMaterials: SupplierTopMaterial[];
  recentDocs: SupplierDoc[];
  photoInvoices: SupplierPhotoInvoice[];
  dictionary: { memory: number; codes: number; matchedMaterials: number };
}

export interface SupplierInsight {
  code: string;
  severity: InsightSeverity;
  text: string;
  supplierName: string | null;
}

export interface SupplierAnalytics {
  from: string;
  to: string;
  monthLabels: string[];
  totals: {
    suppliers: number;
    withPurchases: number;
    active90: number;
    net: number;
    docs: number;
    top3SharePct: number;
    withoutPib: number;
    ownStores: number;
    photoInvoices: number;
  };
  rows: SupplierRow[];
  insights: SupplierInsight[];
}

const round2 = (n: number): number => Math.round((n + Number.EPSILON) * 100) / 100;
const round3 = (n: number): number => Math.round((n + Number.EPSILON) * 1000) / 1000;

const iso = (d: Date): string => d.toISOString().slice(0, 10);
const addDays = (value: string, delta: number): string => {
  const d = new Date(`${value}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() + delta);
  return iso(d);
};
const monthKey = (value: string): string => value.slice(0, 7);
const MONTHS = ['янв', 'фев', 'мар', 'апр', 'май', 'июн', 'июль', 'авг', 'сен', 'окт', 'ноя', 'дек'];
const monthLabel = (key: string): string => {
  const [y, m] = key.split('-');
  return `${MONTHS[Number(m) - 1]} ${y.slice(2)}`;
};

/** Медиана интервала между датами поставок в днях (null — дат меньше двух). */
export function medianInterval(dates: string[]): number | null {
  const uniq = [...new Set(dates)].sort();
  if (uniq.length < 2) return null;
  const gaps: number[] = [];
  for (let i = 1; i < uniq.length; i += 1) {
    gaps.push(Math.round((Date.parse(uniq[i]) - Date.parse(uniq[i - 1])) / 86400000));
  }
  gaps.sort((a, b) => a - b);
  const mid = Math.floor(gaps.length / 2);
  return gaps.length % 2 ? gaps[mid] : Math.round((gaps[mid - 1] + gaps[mid]) / 2);
}

/** Изменение цены, %: null — предыдущей цены нет или она нулевая. */
export function priceDeltaPct(price: number, prevPrice: number | null): number | null {
  if (prevPrice == null || !(prevPrice > 0)) return null;
  return Math.round(((price / prevPrice - 1) * 100 + Number.EPSILON) * 10) / 10;
}

/** Наши точки: магазины фигурируют поставщиками (RE-накладные на производство). */
export function isOwnStoreSupplier(name: string, storeKeys: Set<string>): boolean {
  const n = name.trim().toLowerCase().replace(/\s+/g, ' ');
  if (storeKeys.has(n)) return true;
  return /^(mix\s*markt|магазин|mix\s*\d{3,5}|store-)/.test(n);
}

export function periodParams(rawFrom: unknown, rawTo: unknown): { from: string; to: string } {
  const check = (v: unknown): string => {
    const s = String(v ?? '');
    const parsed = new Date(`${s}T00:00:00Z`);
    if (!/^\d{4}-\d{2}-\d{2}$/.test(s) || Number.isNaN(parsed.getTime()) || parsed.toISOString().slice(0, 10) !== s) {
      throw new ApiError(400, 'Дата требуется в формате YYYY-MM-DD');
    }
    return s;
  };
  const to = rawTo == null || rawTo === '' ? iso(new Date()) : check(rawTo);
  const from = rawFrom == null || rawFrom === '' ? addDays(to, -365) : check(rawFrom);
  if (from > to) throw new ApiError(400, 'Начало периода позже конца');
  return { from, to };
}

interface WaybillRow {
  supplier: string;
  number: string;
  doc_date: string;
  total_net: number;
  total_gross: number;
  status: string;
}

interface ItemRow {
  supplier: string;
  material_id: number;
  name: string;
  unit: string;
  dim: string;
  category: string;
  qty: number;
  net: number;
}

interface SupplierRef {
  id: number;
  code: string | null;
  name: string;
  legalName: string | null;
  address: string | null;
  pib: string | null;
  mb: string | null;
  accounts: unknown;
  gln: string | null;
  contact: string | null;
  phone: string | null;
  email: string | null;
}

export async function supplierAnalytics(input: { from: string; to: string; kind: 'all' | SupplierKind }): Promise<SupplierAnalytics> {
  const { from, to } = input;
  const today = iso(new Date());

  const [suppliersQ, storesQ, waybillsQ, itemsQ, memoryQ, codesQ, invoicesQ] = await Promise.all([
    pool.query<SupplierRef>(`
      select id, code, name, legal_name as "legalName", address, pib, mb, accounts, gln, contact, phone, email
        from suppliers order by name`),
    pool.query<{ id: number; code: string; name: string }>('select id, code, name from stores'),
    pool.query<WaybillRow>(`
      select supplier, number, to_char(doc_date, 'YYYY-MM-DD') as doc_date,
             total_net::float8 as total_net, total_gross::float8 as total_gross, status
        from waybills
       where status <> 'reversed' and doc_date between $1::date and $2::date
       order by doc_date, id`, [from, to]),
    pool.query<ItemRow>(`
      select w.supplier, i.product_id as material_id, m.name, u.code as unit, u.dimension as dim,
             coalesce(c.name, 'Без категории') as category,
             coalesce(i.stock_qty,i.qty)::float8 as qty, (i.qty * i.price)::float8 as net
        from waybill_items i
        join waybills w on w.id = i.waybill_id
        join materials m on m.id = i.product_id and m.unit_id=coalesce(i.stock_unit_id,i.unit_id)
        join units u on u.id = m.unit_id
        left join material_categories c on c.id = m.category_id
       where w.status <> 'reversed' and w.doc_date between $1::date and $2::date`, [from, to]),
    pool.query<{ supplier_id: number; n: number; products: number }>(`
      select supplier_id, count(*)::int as n, count(distinct product_id)::int as products
        from supplier_line_memory group by 1`),
    pool.query<{ supplier_id: number; n: number }>(`
      select supplier_id, count(*)::int as n from supplier_item_codes group by 1`),
    pool.query<{ id: number; supplier_id: number; number: string; date: string; gross: number | null; source_file: string | null }>(`
      select id, supplier_id, number, to_char(doc_date, 'YYYY-MM-DD') as date,
             total_gross::float8 as gross, source_file
        from supplier_invoices order by doc_date desc, id desc`),
  ]);

  // период той же длины до from — для изменения цен
  const spanDays = Math.round((Date.parse(to) - Date.parse(from)) / 86400000);
  const prevTo = addDays(from, -1);
  const prevFrom = addDays(prevTo, -spanDays);
  const prevItemsQ = await pool.query<ItemRow>(`
    select w.supplier, i.product_id as material_id, m.name, u.code as unit, u.dimension as dim,
           coalesce(c.name, 'Без категории') as category,
           coalesce(i.stock_qty,i.qty)::float8 as qty, (i.qty * i.price)::float8 as net
      from waybill_items i
      join waybills w on w.id = i.waybill_id
      join materials m on m.id = i.product_id and m.unit_id=coalesce(i.stock_unit_id,i.unit_id)
      join units u on u.id = m.unit_id
      left join material_categories c on c.id = m.category_id
     where w.status <> 'reversed' and w.doc_date between $1::date and $2::date`, [prevFrom, prevTo]);

  const storeKeys = new Set<string>();
  for (const s of storesQ.rows) {
    storeKeys.add(s.name.trim().toLowerCase().replace(/\s+/g, ' '));
    storeKeys.add(s.code.trim().toLowerCase().replace(/\s+/g, ' '));
  }
  const kindOf = (name: string): SupplierKind => (isOwnStoreSupplier(name, storeKeys) ? 'own' : 'external');

  // месячный ряд
  const toMonth = monthKey(to);
  const months: string[] = [];
  {
    const [y0, m0] = toMonth.split('-').map(Number);
    for (let i = 11; i >= 0; i -= 1) {
      const d = new Date(Date.UTC(y0, m0 - 1 - i, 1));
      months.push(`${d.getUTCFullYear()}-${String(d.getUTCMonth() + 1).padStart(2, '0')}`);
    }
  }
  const monthIndex = new Map(months.map((m, i) => [m, i]));

  const bySupplier = new Map<string, { docs: WaybillRow[]; net: number; dates: Set<string>; months: number[]; materials: Map<number, SupplierTopMaterial>; categories: Set<string> }>();
  const ensure = (name: string) => {
    let acc = bySupplier.get(name);
    if (!acc) {
      acc = { docs: [], net: 0, dates: new Set(), months: months.map(() => 0), materials: new Map(), categories: new Set() };
      bySupplier.set(name, acc);
    }
    return acc;
  };
  for (const w of waybillsQ.rows) {
    const acc = ensure(w.supplier);
    acc.docs.push(w);
    acc.net += Number(w.total_net);
    acc.dates.add(w.doc_date);
    const mi = monthIndex.get(monthKey(w.doc_date));
    if (mi != null) acc.months[mi] = round2(acc.months[mi] + Number(w.total_net));
  }
  for (const it of itemsQ.rows) {
    const acc = ensure(it.supplier);
    acc.categories.add(it.category);
    const cur = acc.materials.get(it.material_id) ?? {
      materialId: it.material_id, name: it.name,
      unit: it.dim === 'count' ? 'шт' : it.dim === 'volume' ? 'л' : 'кг',
      category: it.category, qty: 0, net: 0, price: 0, prevPrice: null, priceDeltaPct: null, sharePct: 0,
    };
    const factor = it.dim === 'count' ? 1 : 1000;
    cur.qty += Number(it.qty) / factor;
    cur.net += Number(it.net);
    acc.materials.set(it.material_id, cur);
  }
  const prevPrice = new Map<string, { qty: number; net: number }>();
  for (const it of prevItemsQ.rows) {
    const key = `${it.supplier}|${it.material_id}`;
    const acc = prevPrice.get(key) ?? { qty: 0, net: 0 };
    acc.qty += Number(it.qty) / (it.dim === 'count' ? 1 : 1000);
    acc.net += Number(it.net);
    prevPrice.set(key, acc);
  }

  const totalNetAll = round2([...bySupplier.values()].reduce((a, s) => a + s.net, 0));
  const memory = new Map(memoryQ.rows.map((r) => [Number(r.supplier_id), r]));
  const codes = new Map(codesQ.rows.map((r) => [Number(r.supplier_id), Number(r.n)]));
  const invoicesBySupplier = new Map<number, SupplierPhotoInvoice[]>();
  for (const inv of invoicesQ.rows) {
    const list = invoicesBySupplier.get(Number(inv.supplier_id)) ?? [];
    if (list.length < 12) {
      list.push({ id: Number(inv.id), number: inv.number, date: inv.date, gross: inv.gross == null ? null : Number(inv.gross), sourceFile: inv.source_file });
    }
    invoicesBySupplier.set(Number(inv.supplier_id), list);
  }

  const rows: SupplierRow[] = [];
  const seen = new Set<string>();
  const pushRow = (ref: SupplierRef | null, name: string) => {
    const acc = bySupplier.get(name);
    const norm = name.trim().toLowerCase().replace(/\s+/g, ' ');
    if (!acc && ref == null) return; // имя поставщика вне справочника — только при наличии закупок
    seen.add(norm);
    const docs = acc?.docs ?? [];
    const dates = [...(acc?.dates ?? [])].sort();
    const last = dates.length ? dates[dates.length - 1] : null;
    const first = dates.length ? dates[0] : null;
    const interval = medianInterval(dates);
    const net = round2(acc?.net ?? 0);
    const materials = [...(acc?.materials.values() ?? [])]
      .map((m) => {
        const p = round3(m.qty > 0 ? m.net / m.qty : 0);
        const prev = prevPrice.get(`${name}|${m.materialId}`);
        const prevP = prev && prev.qty > 0 ? round3(prev.net / prev.qty) : null;
        return { ...m, qty: round3(m.qty), net: round2(m.net), price: p, prevPrice: prevP, priceDeltaPct: priceDeltaPct(p, prevP), sharePct: net > 0 ? round2((m.net / net) * 100) : 0 };
      })
      .sort((a, b) => b.net - a.net);
    const last3 = acc ? acc.months.slice(-3).reduce((a, b) => a + b, 0) : 0;
    const prev3 = acc ? acc.months.slice(-6, -3).reduce((a, b) => a + b, 0) : 0;
    const accounts = Array.isArray(ref?.accounts) ? (ref!.accounts as string[]) : [];
    const requisites: SupplierRequisites = {
      address: ref?.address ?? null, pib: ref?.pib ?? null, mb: ref?.mb ?? null,
      accounts, gln: ref?.gln ?? null, contact: ref?.contact ?? null,
      phone: ref?.phone ?? null, email: ref?.email ?? null,
      filled: {
        pib: !!ref?.pib, mb: !!ref?.mb, accounts: accounts.length > 0,
        gln: !!ref?.gln, contact: !!(ref?.contact || ref?.phone || ref?.email),
      },
    };
    rows.push({
      id: ref?.id ?? null,
      code: ref?.code ?? null,
      name,
      kind: kindOf(name),
      requisites,
      docs: docs.length,
      net,
      sharePct: totalNetAll > 0 ? round2((net / totalNetAll) * 100) : 0,
      avgCheck: docs.length ? round2(net / docs.length) : null,
      first, last,
      daysSince: last ? Math.max(0, Math.round((Date.parse(today) - Date.parse(last)) / 86400000)) : null,
      intervalDays: interval,
      months: acc?.months ?? months.map(() => 0),
      trendPct: prev3 > 0 ? Math.round(((last3 / prev3 - 1) * 100 + Number.EPSILON) * 10) / 10 : null,
      categories: [...(acc?.categories ?? [])].sort(),
      materials: acc ? acc.materials.size : 0,
      topMaterials: materials.slice(0, 10),
      recentDocs: docs.slice(-12).reverse().map((d) => ({ number: d.number, date: d.doc_date, net: round2(Number(d.total_net)), gross: round2(Number(d.total_gross)), status: d.status })),
      photoInvoices: invoicesBySupplier.get(ref?.id ?? -1) ?? [],
      dictionary: {
        memory: Number(memory.get(ref?.id ?? -1)?.n ?? 0),
        codes: Number(codes.get(ref?.id ?? -1) ?? 0),
        matchedMaterials: Number(memory.get(ref?.id ?? -1)?.products ?? 0),
      },
    });
  };

  for (const ref of suppliersQ.rows) pushRow(ref, ref.name);
  for (const name of bySupplier.keys()) {
    if (!seen.has(name.trim().toLowerCase().replace(/\s+/g, ' '))) pushRow(null, name);
  }

  const filtered = rows.filter((r) => input.kind === 'all' || r.kind === input.kind);
  const totalNet = round2(filtered.reduce((a, r) => a + r.net, 0));
  for (const r of filtered) r.sharePct = totalNet > 0 ? round2((r.net / totalNet) * 100) : 0;
  const withPurchases = filtered.filter((r) => r.docs > 0);
  const active90 = withPurchases.filter((r) => (r.daysSince ?? 999) <= 90).length;
  const byNet = [...withPurchases].sort((a, b) => b.net - a.net);
  const top3 = byNet.slice(0, 3).reduce((a, r) => a + r.net, 0);
  const top3SharePct = totalNet > 0 ? round2((top3 / totalNet) * 100) : 0;
  const withoutPib = filtered.filter((r) => r.kind === 'external' && !r.requisites.pib).length;
  const ownStores = filtered.filter((r) => r.kind === 'own' && r.docs > 0).length;

  const insights: SupplierInsight[] = [];
  if (top3SharePct > 60) {
    insights.push({
      code: 'concentration', severity: 'risk',
      text: `Топ-3 поставщика дают ${top3SharePct}% закупок (${byNet.slice(0, 3).map((r) => r.name).join(', ')})`,
      supplierName: null,
    });
  }
  for (const r of filtered) {
    if (r.kind === 'external' && !r.requisites.pib) {
      insights.push({ code: 'no-pib', severity: 'warn', text: `${r.name}: не заполнен PIB`, supplierName: r.name });
    }
  }
  for (const r of withPurchases) {
    if (r.daysSince != null && r.intervalDays != null && r.intervalDays > 0 && r.daysSince > Math.max(30, Math.round(r.intervalDays * 2.5))) {
      insights.push({
        code: 'silent', severity: 'warn',
        text: `${r.name}: нет поставок ${r.daysSince} дн при обычном интервале ${r.intervalDays} дн`,
        supplierName: r.name,
      });
    }
    const jumps = r.topMaterials.filter((m) => m.priceDeltaPct != null && m.priceDeltaPct > 10 && m.sharePct >= 5).slice(0, 2);
    for (const m of jumps) {
      insights.push({
        code: 'price-jump', severity: 'warn',
        text: `${r.name}: ${m.name} подорожал на ${m.priceDeltaPct}% (${m.price} дин/${m.unit})`,
        supplierName: r.name,
      });
    }
    if (r.materials >= 10 && r.dictionary.matchedMaterials > 0 && r.dictionary.matchedMaterials < r.materials * 0.5) {
      insights.push({
        code: 'dictionary', severity: 'info',
        text: `${r.name}: сопоставлено ${r.dictionary.matchedMaterials} из ${r.materials} позиций — словарь покрывает меньше половины`,
        supplierName: r.name,
      });
    }
  }
  if (ownStores > 0) {
    insights.push({ code: 'own-stores', severity: 'info', text: `${ownStores} наших точек фигурируют поставщиками — это внутренние накладные`, supplierName: null });
  }
  if (invoicesQ.rows.length > 0) {
    insights.push({
      code: 'photo-archive', severity: 'info',
      text: `Фото-архив: ${invoicesQ.rows.length} оцифрованных фактур не связаны с проведёнными приходами`,
      supplierName: null,
    });
  }

  return {
    from, to,
    monthLabels: months.map(monthLabel),
    totals: {
      suppliers: filtered.length,
      withPurchases: withPurchases.length,
      active90,
      net: totalNet,
      docs: filtered.reduce((a, r) => a + r.docs, 0),
      top3SharePct,
      withoutPib,
      ownStores,
      photoInvoices: invoicesQ.rows.length,
    },
    rows: filtered.sort((a, b) => b.net - a.net || a.name.localeCompare(b.name, 'ru')),
    insights: insights.slice(0, 8),
  };
}
