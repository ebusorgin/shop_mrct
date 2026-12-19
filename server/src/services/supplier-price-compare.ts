/**
 * Сравнение цен одного материала у разных поставщиков — только чтение.
 *
 * Источник: проведённые (не отменённые) накладные `waybills` + строки `waybill_items`
 * (там уже есть product_id, количество в базовой единице и цена без PDV).
 * Ничего не пишет: словарь поставщика, коды и алиасы не затрагиваются.
 */
import { pool } from '../db';

export interface PriceOffer {
  supplier: string;
  /** Последняя цена за единицу отображения (кг/л/шт). */
  lastPrice: number;
  lastDate: string;
  /** Средневзвешенная цена за период. */
  price: number;
  /** Количество в единице отображения. */
  qty: number;
  net: number;
  /** Отклонение средней цены от лучшей, %. */
  deltaPct: number;
}

export interface PriceRow {
  materialId: number;
  name: string;
  unit: string;
  category: string;
  offers: PriceOffer[];
  /** Медиана средних цен по поставщикам. */
  medianPrice: number;
  bestPrice: number;
  bestSupplier: string;
  /** Переплата за период, если бы весь объём брали по лучшей цене. */
  overspend: number;
}

export interface PriceCompare {
  from: string;
  to: string;
  categories: string[];
  rows: PriceRow[];
  totals: { materials: number; suppliers: number; potentialSavings: number };
}

const round2 = (n: number): number => Math.round((n + Number.EPSILON) * 100) / 100;
const round3 = (n: number): number => Math.round((n + Number.EPSILON) * 1000) / 1000;

const unitLabel = (dim: string): string => (dim === 'count' ? 'шт' : dim === 'volume' ? 'л' : 'кг');
const displayFactor = (dim: string): number => (dim === 'count' ? 1 : 1000);

interface AggRow {
  material_id: number;
  name: string;
  unit: string;
  dim: string;
  category: string;
  supplier: string;
  qty: number;
  net: number;
  first: string;
  last: string;
}

interface LastRow {
  material_id: number;
  supplier: string;
  d: string;
  p: number;
}

export async function supplierPriceCompare(input: {
  from: string;
  to: string;
  category?: string | null;
  minSuppliers?: number;
}): Promise<PriceCompare> {
  const minSuppliers = Math.min(10, Math.max(1, input.minSuppliers ?? 2));
  const { rows: aggs } = await pool.query<AggRow>(`
    select i.product_id as material_id, m.name, u.code as unit, u.dimension as dim,
           coalesce(c.name, 'Без категории') as category, w.supplier,
           sum(coalesce(i.stock_qty,i.qty))::float8 as qty, sum(i.qty * i.price)::float8 as net,
           to_char(min(w.doc_date), 'YYYY-MM-DD') as first,
           to_char(max(w.doc_date), 'YYYY-MM-DD') as last
      from waybill_items i
      join waybills w on w.id = i.waybill_id
      join materials m on m.id = i.product_id
      join units u on u.id = m.unit_id
      left join material_categories c on c.id = m.category_id
     where w.status <> 'reversed' and coalesce(i.stock_unit_id,i.unit_id)=m.unit_id and w.doc_date between $1::date and $2::date
       and ($3::text is null or c.name = $3::text)
     group by i.product_id, m.name, u.code, u.dimension, c.name, w.supplier`,
    [input.from, input.to, input.category ?? null]
  );
  const { rows: lasts } = await pool.query<LastRow>(`
    select distinct on (i.product_id, w.supplier)
           i.product_id as material_id, w.supplier,
           to_char(w.doc_date, 'YYYY-MM-DD') as d, coalesce(i.stock_unit_cost,i.price)::float8 as p
      from waybill_items i
      join waybills w on w.id = i.waybill_id
      join materials m on m.id=i.product_id
     where w.status <> 'reversed' and coalesce(i.stock_unit_id,i.unit_id)=m.unit_id and w.doc_date between $1::date and $2::date
     order by i.product_id, w.supplier, w.doc_date desc, w.id desc, i.id desc`,
    [input.from, input.to]
  );
  const lastBy = new Map(lasts.map((l) => [`${l.material_id}|${l.supplier}`, { price: Number(l.p), date: l.d }]));

  const byMaterial = new Map<number, { meta: AggRow; offers: Map<string, PriceOffer> }>();
  for (const a of aggs) {
    const factor = displayFactor(a.dim);
    let m = byMaterial.get(a.material_id);
    if (!m) {
      m = { meta: a, offers: new Map() };
      byMaterial.set(a.material_id, m);
    }
    const qty = Number(a.qty) / factor;
    const net = Number(a.net);
    const price = qty > 0 ? net / qty : 0;
    const last = lastBy.get(`${a.material_id}|${a.supplier}`);
    m.offers.set(a.supplier, {
      supplier: a.supplier,
      lastPrice: last ? round2(last.price * factor) : round2(price),
      lastDate: last?.date ?? a.last,
      price: round2(price),
      qty: round3(qty),
      net: round2(net),
      deltaPct: 0,
    });
  }

  const categories = new Set<string>();
  const rows: PriceRow[] = [];
  for (const { meta, offers } of byMaterial.values()) {
    categories.add(meta.category);
    const list = [...offers.values()].filter((o) => o.qty > 0);
    if (!list.length) continue;
    const avgPrices = list.map((o) => o.price).sort((a, b) => a - b);
    const mid = Math.floor(avgPrices.length / 2);
    const medianPrice = avgPrices.length % 2 ? avgPrices[mid] : (avgPrices[mid - 1] + avgPrices[mid]) / 2;
    const best = list.reduce((acc, o) => (o.price < acc.price ? o : acc), list[0]);
    for (const o of list) o.deltaPct = best.price > 0 ? Math.round((o.price / best.price - 1) * 1000) / 10 : 0;
    const overspend = list.reduce((acc, o) => acc + Math.max(0, o.price - best.price) * o.qty, 0);
    rows.push({
      materialId: Number(meta.material_id),
      name: meta.name,
      unit: unitLabel(meta.dim),
      category: meta.category,
      offers: list.sort((a, b) => a.price - b.price),
      medianPrice: round2(medianPrice),
      bestPrice: best.price,
      bestSupplier: best.supplier,
      overspend: round2(overspend),
    });
  }

  const comparable = rows.filter((r) => r.offers.length >= Math.max(2, minSuppliers));
  const suppliers = new Set<string>();
  for (const r of comparable) for (const o of r.offers) suppliers.add(o.supplier);
  return {
    from: input.from,
    to: input.to,
    categories: [...categories].sort((a, b) => a.localeCompare(b, 'ru')),
    rows: comparable.sort((a, b) => b.overspend - a.overspend || a.name.localeCompare(b.name, 'ru')),
    totals: {
      materials: comparable.length,
      suppliers: suppliers.size,
      potentialSavings: round2(comparable.reduce((a, r) => a + r.overspend, 0)),
    },
  };
}
