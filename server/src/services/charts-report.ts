/**
 * Данные для вкладки «Графики» отчётов.
 *
 * Принципы, которые здесь держим:
 *  • продажи считаются тем же слоем метрик, что и вкладки «По позициям/По месяцам»
 *    и месячная выгрузка (salesMeasures) — график и таблица не могут разойтись;
 *  • склад, закупки и состав рецептур агрегируются запросами в PostgreSQL, в браузер
 *    уходит уже свёрнутая выборка, а не журнал операций;
 *  • там, где данных нет, график остаётся пустым с объяснением причины — никаких
 *    фиктивных значений и «красивых» оценок;
 *  • у каждого графика есть формула и единица, они возвращаются вместе с данными.
 *
 * Ограничение CRM, важное для всех графиков продаж: цены, себестоимость и вес
 * фасовки берутся текущие, снимков цен нет — изменение цены пересчитывает историю.
 */
import { config } from '../config';
import { pool } from '../db';
import { currencySettings } from './settings';
import { canonName, previousPeriod, salesMeasures, type SalesMeasure } from './sales-report';

export type Granularity = 'day' | 'week' | 'month';

/** Одна точка временной оси по продажам. */
export interface ChartPoint {
  key: string;
  label: string;
  revenue: number;
  cost: number;
  profit: number | null;
  /** Выручка позиций с заданной себестоимостью — база прибыли. */
  costedRevenue: number;
  /** Валовая маржа = прибыль ÷ выручка × 100. */
  marginPct: number | null;
  /** Наценка = прибыль ÷ себестоимость × 100. */
  markupPct: number | null;
  /** Food cost = себестоимость ÷ выручка × 100. */
  foodCostPct: number | null;
  weightKg: number;
  packages: number;
  orders: number;
  positions: number;
  /** Выручка ÷ вес: средняя цена реализации за кг. */
  revenuePerKg: number | null;
  costPerKg: number | null;
  profitPerKg: number | null;
  avgCheck: number | null;
  deliveryDays: number;
}

/** Позиция номенклатуры со всеми классификациями. */
export interface ChartItem {
  key: string;
  name: string;
  catalog: string;
  color: string;
  icon: string;
  unit: string;
  revenue: number;
  cost: number;
  profit: number | null;
  marginPct: number | null;
  markupPct: number | null;
  sharePct: number;
  weightKg: number;
  packages: number;
  orders: number;
  /** Выручка по каждой точке периода — база XYZ. */
  values: number[];
  /** Коэффициент вариации выручки по периодам, %; null — периодов меньше двух. */
  cv: number | null;
  abcClass: 'A' | 'B' | 'C' | null;
  xyzClass: 'X' | 'Y' | 'Z' | null;
  /** Изменение между первой и последней продающей точкой, %. */
  trendPct: number | null;
}

export interface ChartClassSummary {
  count: number;
  revenue: number;
  profit: number | null;
  sharePct: number;
}

export interface ChartsReport {
  from: string;
  to: string;
  currency: string;
  granularity: Granularity;
  /** Точки продаж за выбранный период. */
  points: ChartPoint[];
  /** Продажи за предыдущий период той же длины (выровнены по индексу точек). */
  previous: { from: string; to: string; points: ChartPoint[] };
  /** Продажи за аналогичный период прошлого года. */
  lastYear: { from: string; to: string; points: ChartPoint[] };
  totals: ChartPoint;
  previousTotals: ChartPoint;
  lastYearTotals: ChartPoint;
  /** Продажи по каталогам: структура и sales mix по точкам. */
  catalogs: {
    key: string;
    name: string;
    color: string;
    icon: string;
    revenue: number;
    cost: number;
    profit: number | null;
    weightKg: number;
    packages: number;
    orders: number;
    sharePct: number;
    values: number[];
    weights: number[];
  }[];
  stores: {
    name: string;
    revenue: number;
    cost: number;
    profit: number | null;
    weightKg: number;
    packages: number;
    orders: number;
    sharePct: number;
    marginPct: number | null;
    markupPct: number | null;
    avgCheck: number | null;
  }[];
  items: ChartItem[];
  abc: {
    classes: Record<'A' | 'B' | 'C', ChartClassSummary>;
    cumulative: { name: string; value: number; cumPct: number; cls: 'A' | 'B' | 'C' }[];
  };
  xyz: {
    classes: Record<'X' | 'Y' | 'Z', ChartClassSummary>;
    buckets: number;
    classified: number;
  };
  matrix: { abc: 'A' | 'B' | 'C'; xyz: 'X' | 'Y' | 'Z'; count: number; revenue: number }[];
  /** Теоретическая себестоимость проданного по составу рецептуры. */
  costBreakdown: {
    name: string;
    catalog: string;
    soldKg: number;
    packages: number;
    revenue: number;
    raw: number;
    semi: number;
    tare: number;
    recipeCost: number;
    /** Учтённая себестоимость из фасовки (cost_price × количество). */
    bookCost: number;
    /** Теория минус учтённая: >0 — в фасовке задано меньше состава. */
    diff: number;
    diffPct: number | null;
    shares: { raw: number; semi: number; tare: number };
  }[];
  costBreakdownNote: string;
  /** Покрытие состава ценой: сколько ингредиентов recipes имеют ненулевую среднюю себестоимость. */
  costCoverage: { ingredients: number; priced: number };
  stock: {
    asOf: string;
    total: number;
    totalQty: number | null;
    quantities: Record<string,number>;
    tracked: number;
    byCategory: { name: string; value: number; qty: number | null; quantities: Record<string,number>; items: number; belowMin: number }[];
    belowMin: { name: string; qty: number; min: number; unit: string; value: number }[];
    aging: {
      buckets: { label: string; value: number; qty: number | null; quantities: Record<string,number>; items: number }[];
      byCategory: { name: string; values: number[] }[];
      allocated: number;
      total: number;
    };
    trend: {
      key: string;
      label: string;
      opening: number;
      receipts: number;
      writeoffs: number;
      closing: number;
      openingQty: number;
      qty: number;
    }[];
    turnover: { key: string; label: string; cogs: number; avgStock: number; turns: number | null; days: number | null }[];
    /** Приход и списание по позициям сырья за период (топ по обороту в деньгах). */
    flow: {
      name: string;
      unit: string;
      category: string;
      receivedQty: number;
      receivedValue: number;
      writtenQty: number;
      writtenValue: number;
    }[];
    movements: number;
    firstMovement: string | null;
  };
  /** Закупки по проведённым накладным: цены без PDV. */
  purchases: {
    months: { key: string; label: string; net: number; docs: number; items: number }[];
    total: number;
    docs: number;
    suppliers: { name: string; net: number; docs: number; items: number; sharePct: number }[];
    categories: { name: string; net: number; docs: number; sharePct: number }[];
    priceTrend: {
      name: string;
      unit: string;
      category: string;
      spend: number;
      points: { key: string; label: string; price: number; qty: number; spend: number; docs: number }[];
    }[];
    periods: { key: string; label: string }[];
  };
  /** Фактические списания сырья за период. */
  writeoffs: {
    buckets: { key: string; label: string; cost: number; qty: number; docs: number }[];
    reasons: { label: string; code: string; cost: number; qty: number; docs: number; sharePct: number }[];
    total: number;
  };
  /** Графики из техзадания, которые CRM сейчас построить не может. */
  unavailable: { title: string; spec: string; reason: string }[];
}

const MONTHS_SHORT = [
  'янв', 'фев', 'мар', 'апр', 'май', 'июн', 'июль', 'авг', 'сен', 'окт', 'ноя', 'дек',
];

const round2 = (n: number): number => Math.round((n + Number.EPSILON) * 100) / 100;
const round3 = (n: number): number => Math.round((n + Number.EPSILON) * 1000) / 1000;

function pad(n: number): string {
  return String(n).padStart(2, '0');
}

function iso(d: Date): string {
  return `${d.getUTCFullYear()}-${pad(d.getUTCMonth() + 1)}-${pad(d.getUTCDate())}`;
}

function addDays(value: string, delta: number): string {
  const d = new Date(`${value}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() + delta);
  return iso(d);
}

/** Понедельник недели, в которую попадает дата — граница бакета «неделя». */
function weekStart(value: string): string {
  const day = new Date(`${value}T00:00:00Z`).getUTCDay(); // 0 — воскресенье
  return addDays(value, day === 0 ? -6 : 1 - day);
}

/** Детализация оси времени: до 45 дней — дни, до 140 — недели, дальше месяцы. */
export function pickGranularity(from: string, to: string): Granularity {
  const days = (Date.parse(`${to}T00:00:00Z`) - Date.parse(`${from}T00:00:00Z`)) / 86_400_000 + 1;
  if (days <= 45) return 'day';
  if (days <= 140) return 'week';
  return 'month';
}

/** Все бакеты периода: пустые даты тоже нужны, чтобы график не «прыгал». */
export function bucketKeys(gran: Granularity, from: string, to: string): string[] {
  const out: string[] = [];
  if (gran === 'month') {
    let [y, m] = [Number(from.slice(0, 4)), Number(from.slice(5, 7))];
    const end = to.slice(0, 7);
    for (let guard = 0; guard < 240; guard += 1) {
      const key = `${y}-${pad(m)}`;
      out.push(key);
      if (key >= end) break;
      m += 1;
      if (m > 12) {
        m = 1;
        y += 1;
      }
    }
    return out;
  }
  let cursor = gran === 'week' ? weekStart(from) : from;
  for (let guard = 0; guard < 400; guard += 1) {
    out.push(cursor);
    if (cursor >= to) break;
    cursor = addDays(cursor, gran === 'week' ? 7 : 1);
  }
  return out;
}

export function bucketKey(gran: Granularity, date: string): string {
  if (gran === 'month') return date.slice(0, 7);
  if (gran === 'week') return weekStart(date);
  return date;
}

export function bucketLabel(gran: Granularity, key: string): string {
  if (gran === 'month') {
    const [y, m] = key.split('-').map(Number);
    const name = MONTHS_SHORT[(m ?? 1) - 1] ?? key;
    return y === new Date().getUTCFullYear() ? name : `${name} ${String(y).slice(2)}`;
  }
  const [, m, d] = key.split('-');
  return `${d}.${m}`;
}

/** Сдвиг периода на N лет назад — для сравнения с прошлым годом. */
function shiftYears(range: { from: string; to: string }, years: number): { from: string; to: string } {
  const shift = (value: string): string => {
    const [y, m, d] = value.split('-').map(Number);
    const lastDay = new Date(Date.UTC(y + years, m, 0)).getUTCDate();
    return `${y + years}-${pad(m)}-${pad(Math.min(d, lastDay))}`;
  };
  return { from: shift(range.from), to: shift(range.to) };
}

interface PointAcc {
  revenue: number;
  cost: number;
  costedRevenue: number;
  weightKg: number;
  packages: number;
  orders: Set<number>;
  positions: Set<number>;
  days: Set<string>;
}

function emptyAcc(): PointAcc {
  return {
    revenue: 0,
    cost: 0,
    costedRevenue: 0,
    weightKg: 0,
    packages: 0,
    orders: new Set<number>(),
    positions: new Set<number>(),
    days: new Set<string>(),
  };
}

function bump(acc: PointAcc, m: SalesMeasure): void {
  acc.revenue = round2(acc.revenue + m.revenue);
  acc.cost = round2(acc.cost + m.cost);
  if (m.costed) acc.costedRevenue = round2(acc.costedRevenue + m.revenue);
  acc.weightKg += m.weightKg;
  acc.packages += m.packages;
  acc.orders.add(m.orderId);
  acc.positions.add(m.packagingId);
  acc.days.add(m.date);
}

function accToPoint(key: string, gran: Granularity, acc: PointAcc): ChartPoint {
  const profit = acc.costedRevenue > 0 ? round2(acc.costedRevenue - acc.cost) : null;
  return {
    key,
    label: key === '__total' ? 'Итого' : bucketLabel(gran, key),
    revenue: round2(acc.revenue),
    cost: round2(acc.cost),
    profit,
    costedRevenue: round2(acc.costedRevenue),
    marginPct: profit != null && acc.revenue > 0 ? round2((profit / acc.revenue) * 100) : null,
    markupPct: profit != null && acc.cost > 0 ? round2((profit / acc.cost) * 100) : null,
    foodCostPct: acc.revenue > 0 ? round2((acc.cost / acc.revenue) * 100) : null,
    weightKg: round3(acc.weightKg),
    packages: acc.packages,
    orders: acc.orders.size,
    positions: acc.positions.size,
    revenuePerKg: acc.weightKg > 0 ? round2(acc.revenue / acc.weightKg) : null,
    costPerKg: acc.weightKg > 0 ? round2(acc.cost / acc.weightKg) : null,
    profitPerKg: profit != null && acc.weightKg > 0 ? round2(profit / acc.weightKg) : null,
    avgCheck: acc.orders.size > 0 ? round2(acc.revenue / acc.orders.size) : null,
    deliveryDays: acc.days.size,
  };
}

/** Точки периода + итог: заказы и позиции считаются один раз по всему периоду. */
function aggregate(measures: SalesMeasure[], gran: Granularity, keys: string[]): { points: ChartPoint[]; totals: ChartPoint } {
  const accs = new Map<string, PointAcc>();
  for (const key of keys) accs.set(key, emptyAcc());
  const total = emptyAcc();
  for (const m of measures) {
    const key = bucketKey(gran, m.date);
    const acc = accs.get(key) ?? emptyAcc();
    accs.set(key, acc);
    bump(acc, m);
    bump(total, m);
  }
  const ordered = [...accs.keys()].sort();
  return {
    points: ordered.map((key) => accToPoint(key, gran, accs.get(key) as PointAcc)),
    totals: accToPoint('__total', gran, total),
  };
}

/** Коэффициент вариации: СКО по продающим периодам / среднее × 100. */
function coefficientOfVariation(values: number[]): number | null {
  const positive = values.filter((v) => v > 0);
  if (positive.length < 2) return null;
  const mean = positive.reduce((a, b) => a + b, 0) / positive.length;
  if (!(mean > 0)) return null;
  const variance = positive.reduce((a, b) => a + (b - mean) ** 2, 0) / positive.length;
  return round2((Math.sqrt(variance) / mean) * 100);
}

const abcClassOf = (cumPct: number): 'A' | 'B' | 'C' => (cumPct <= 80 ? 'A' : cumPct <= 95 ? 'B' : 'C');

const xyzClassOf = (cv: number | null): 'X' | 'Y' | 'Z' | null =>
  cv == null ? null : cv <= 10 ? 'X' : cv <= 25 ? 'Y' : 'Z';

/** Класс ABC по метрике: 80 % накопленной доли — A, до 95 % — B, остальное — C. */
function classifyAbc(rows: { key: string; value: number }[]): Map<string, 'A' | 'B' | 'C'> {
  const total = rows.reduce((a, r) => a + Math.max(0, r.value), 0);
  const out = new Map<string, 'A' | 'B' | 'C'>();
  if (total <= 0) return out;
  let cum = 0;
  for (const row of [...rows].sort((a, b) => b.value - a.value)) {
    cum += Math.max(0, row.value);
    out.set(row.key, abcClassOf((cum / total) * 100));
  }
  return out;
}

const classSummary = (
  list: { revenue: number; profit: number | null }[],
  totalRevenue: number
): ChartClassSummary => {
  const revenue = round2(list.reduce((a, i) => a + i.revenue, 0));
  return {
    count: list.length,
    revenue,
    profit: list.every((i) => i.profit == null) ? null : round2(list.reduce((a, i) => a + (i.profit ?? 0), 0)),
    sharePct: totalRevenue > 0 ? round2((revenue / totalRevenue) * 100) : 0,
  };
};

interface StockRow {
  name: string;
  qty: number;
  avgCost: number;
  value: number;
  category: string;
  minStock: number;
  unit: string;
}

async function stockRows(): Promise<StockRow[]> {
  const { rows } = await pool.query<StockRow>(
    `select m.name,
            s.qty::float8 as qty,
            s.avg_cost::float8 as "avgCost",
            (s.qty * s.avg_cost)::float8 as value,
            coalesce(nullif(c.name, ''), 'Без категории') as category,
            m.min_stock::float8 as "minStock",
            u.code as unit
       from stock s
       join materials m on m.id = s.product_id and m.active
       left join material_categories c on c.id = m.category_id
       join units u on u.id = m.unit_id
      order by value desc`
  );
  return rows;
}

interface DayMovement {
  d: string;
  receiptQty: number;
  receiptValue: number;
  writeoffQty: number;
  writeoffValue: number;
  adjustQty: number;
}

/** Журнал склада по дням: приход, расход и корректировки в деньгах и единицах. */
async function movementDays(until: string): Promise<DayMovement[]> {
  const { rows } = await pool.query<DayMovement>(
    `select to_char((created_at at time zone 'Europe/Belgrade')::date, 'YYYY-MM-DD') as d,
            coalesce(sum(qty) filter (where type = 'receipt'), 0)::float8 as "receiptQty",
            coalesce(sum(qty * unit_cost) filter (where type = 'receipt' or (type='adjustment' and qty>0)), 0)::float8 as "receiptValue",
            coalesce(sum(qty) filter (where type = 'writeoff'), 0)::float8 as "writeoffQty",
            coalesce(sum(qty * unit_cost) filter (where type = 'writeoff' or (type='adjustment' and qty<0)), 0)::float8 as "writeoffValue",
            coalesce(sum(qty) filter (where type = 'adjustment'), 0)::float8 as "adjustQty"
       from movements
      where (created_at at time zone 'Europe/Belgrade')::date <= $1::date
      group by 1
      order by 1`,
    [until]
  );
  return rows;
}

const DOC_TYPE_LABEL: Record<string, string> = {
  store_delivery: 'Списание по доставке',
  delivery_writeoff: 'Списание по доставке',
  map_batch: 'Выпуск партии',
  map_ship: 'Отгрузка готового',
  waybill: 'Сторно накладной',
  lot_return: 'Возврат поставщику',
  lot_loss: 'Порча',
  import: 'Приход из накладной',
  batch: 'Партия производства',
  semi: 'Полуфабрикаты',
  manual: 'Ручное списание',
  other: 'Прочее',
};

const reasonLabel = (code: string): string => DOC_TYPE_LABEL[code] ?? code;

type Quantities = Record<string,number>;
function addQty(totals: Quantities, unit:string, qty:number) {
  if (qty) totals[unit] = round3((totals[unit] ?? 0) + qty);
}
function singleQty(totals:Quantities) {
  const values = Object.values(totals);
  return values.length > 1 ? null : values[0] ?? 0;
}

/** В пилоте возраст определяет дата получения каждой оставшейся партии. */
async function agingRows(): Promise<{ category: string; bucket: string; unit?: string; qty: number; value: number; items: number }[]> {
  if (config.batch) {
    const { rows } = await pool.query(`
      with base as (
        select product_id, received_on as d, qty_left as qty, qty_left*unit_cost as amount
          from stock_lots where status='active' and qty_left>0 and location_code='central'
        union all
        select s.product_id,null,s.qty-coalesce(sum(b.qty_left),0),
               s.qty*s.avg_cost-coalesce(sum(b.qty_left*b.unit_cost),0)
          from stock s left join stock_lots b on b.product_id=s.product_id and b.status='active' and b.location_code='central'
         group by s.product_id,s.qty,s.avg_cost having s.qty>coalesce(sum(b.qty_left),0)
      )
      select coalesce(c.name,'Без категории') category,
        case when d is null then 'Не сверено' when d>stock_day then 'Будущий приход'
             when d>=stock_day-7 then '0–7' when d>=stock_day-30 then '8–30' when d>=stock_day-60 then '31–60' else '60+' end bucket,
        u.code as unit, sum(qty)::float8 qty, sum(amount)::float8 value, count(distinct product_id)::int items
      from base join materials m on m.id=product_id and m.active join units u on u.id=m.unit_id left join material_categories c on c.id=m.category_id
      cross join (select (now() at time zone 'Europe/Belgrade')::date as stock_day) t group by 1,2,3 order by 1,2`);
    return rows;
  }
  const { rows } = await pool.query<{ category: string; bucket: string; qty: number; value: number; items: number }>(
    `with r as (
       select i.product_id, w.doc_date as d, coalesce(sum(i.qty), 0)::numeric as q
         from waybill_items i
         join waybills w on w.id = i.waybill_id and w.status <> 'reversed'
        group by 1, 2
     ),
     m as (
       select product_id, d, greatest(0, -coalesce(sum(delta), 0)) as q
         from (select product_id, created_at::date as d, qty as delta
                 from movements where type = 'writeoff'
               union all
               select product_id, created_at::date as d, -qty as delta
                 from movements where type = 'adjustment' and qty < 0) x
        group by 1, 2
     ),
     u as (
       select product_id, d, q, 0::int as src from r
       union all
       select product_id, d, q, 1::int as src from m
     ),
     w as (
       select product_id, d, q, src,
              coalesce(sum(q) filter (where src = 1)
                         over (partition by product_id order by d, src
                               rows between unbounded preceding and 1 preceding), 0) as cum_before
         from u
     ),
     b as (
       select product_id, d, q, src, cum_before,
              coalesce(sum(q) filter (where src = 0)
                         over (partition by product_id order by d, src
                               rows between unbounded preceding and 1 preceding), 0) as cum_in
         from w
     ),
     batch as (
       select b.product_id, b.d,
              greatest(0, least(b.q, coalesce(s.qty, 0) - (b.cum_in - b.cum_before)))::float8 as remaining
         from b
         left join stock s on s.product_id = b.product_id
        where b.src = 0
     )
     select coalesce(nullif(c.name, ''), 'Без категории') as category,
            case when bt.d >= current_date - 7  then '0–7'
                 when bt.d >= current_date - 30 then '8–30'
                 when bt.d >= current_date - 60 then '31–60'
                 else '60+' end as bucket,
            sum(bt.remaining)::float8 as qty,
            sum(bt.remaining * coalesce(st.avg_cost, 0))::float8 as value,
            count(distinct bt.product_id)::int as items
       from batch bt
       join materials p on p.id = bt.product_id and p.active
       left join material_categories c on c.id = p.category_id
       left join stock st on st.product_id = bt.product_id
      where bt.remaining > 0
      group by 1, 2
      order by 1, 2`
  );
  return rows;
}

interface RecipeInput {
  materialId: number | null;
  subProductId: number | null;
  qty: number;
  lossPct: number;
}

interface RecipeCost {
  /** Прямое сырьё на 1 единицу выхода рецептуры. */
  raw: number;
  /** Стоимость сырья, спрятанного внутри полуфабрикатов. */
  semi: number;
  expanded: boolean;
  /** ids сырья, из которого сложилась стоимость — нужно для оценки покрытия ценой. */
  materials: Set<number>;
}

/**
 * Раскрытие состава рецептуры в деньги на 1 единицу выхода:
 * расход брутто = qty / (1 − loss/100), на единицу = брутто / portion_qty,
 * себестоимость сырья — stock.avg_cost. Полуфабрикаты раскрываются рекурсивно.
 */
function expandRecipeCost(
  productId: number,
  recipes: Map<number, RecipeInput[]>,
  portionQty: Map<number, number>,
  costOf: (materialId: number) => number,
  depth = 0,
  path: Set<number> = new Set(),
  materials: Set<number> = new Set()
): RecipeCost {
  const out: RecipeCost = { raw: 0, semi: 0, expanded: false, materials };
  if (depth > 12 || path.has(productId)) return out;
  const portion = portionQty.get(productId) ?? 0;
  const nodes = recipes.get(productId);
  if (!nodes?.length || !(portion > 0)) return out;
  path.add(productId);
  out.expanded = true;
  for (const node of nodes) {
    const loss = Math.min(99.999, Math.max(0, node.lossPct));
    const perUnit = node.qty / (1 - loss / 100) / portion;
    if (node.materialId != null) {
      materials.add(node.materialId);
      out.raw += perUnit * costOf(node.materialId);
    } else if (node.subProductId != null) {
      const sub = expandRecipeCost(node.subProductId, recipes, portionQty, costOf, depth + 1, path, materials);
      out.semi += perUnit * (sub.raw + sub.semi);
    }
  }
  path.delete(productId);
  return out;
}

/** Себестоимость проданного по составу рецептуры + тара — верхние позиции по выручке. */
async function costBreakdownRows(
  measures: SalesMeasure[],
  limit: number
): Promise<{ rows: ChartsReport['costBreakdown']; note: string; coverage: ChartsReport['costCoverage'] }> {
  interface SkuRow {
    id: number;
    productId: number;
    qtyBase: number;
    dimension: string;
    tareCost: number;
  }
  const [skuRes, productRes, nodeRes, stockRes] = await Promise.all([
    pool.query<SkuRow>(
      `select s.id, s.product_id as "productId", s.qty_base::float8 as "qtyBase", u.dimension,
              coalesce((select sum(p.avg_cost::float8)
                          from product_sku_packages l join packages p on p.id = l.package_id
                         where l.sku_id = s.id), 0) as "tareCost"
         from product_skus s
         join products tc on tc.id = s.product_id
         join units u on u.id = tc.unit_id`
    ),
    pool.query<{ id: number; portionQty: number }>(
      'select id, portion_qty::float8 as "portionQty" from products'
    ),
    pool.query<RecipeInput & { productId: number }>(
      `select product_id as "productId", material_id as "materialId",
              sub_product_id as "subProductId", qty::float8 as qty, loss_pct::float8 as "lossPct"
         from product_nodes`
    ),
    pool.query<{ id: number; avgCost: number }>(
      'select product_id as id, avg_cost::float8 as "avgCost" from stock'
    ),
  ]);

  const skus = new Map<number, SkuRow>(skuRes.rows.map((r) => [Number(r.id), r]));
  const portionQty = new Map<number, number>(productRes.rows.map((r) => [Number(r.id), Number(r.portionQty)]));
  const recipes = new Map<number, RecipeInput[]>();
  for (const node of nodeRes.rows) {
    const list = recipes.get(Number(node.productId)) ?? [];
    list.push({
      materialId: node.materialId,
      subProductId: node.subProductId,
      qty: Number(node.qty),
      lossPct: Number(node.lossPct),
    });
    recipes.set(Number(node.productId), list);
  }
  const avgCostOf = new Map<number, number>(stockRes.rows.map((r) => [Number(r.id), Number(r.avgCost)]));
  const costOf = (id: number): number => avgCostOf.get(id) ?? 0;

  interface Agg {
    name: string;
    catalog: string;
    revenue: number;
    bookCost: number;
    weightKg: number;
    packages: number;
    raw: number;
    semi: number;
    tare: number;
    recipeCost: number;
    hasRecipe: boolean;
  }
  const items = new Map<string, Agg>();
  const bySku = new Map<number, SalesMeasure[]>();
  for (const m of measures) {
    const list = bySku.get(m.packagingId) ?? [];
    list.push(m);
    bySku.set(m.packagingId, list);
  }

  let tareSkus = 0;
  let expandedSkus = 0;
  const usedMaterials = new Set<number>();
  const recipeCache = new Map<number, RecipeCost>();
  for (const [skuId, list] of bySku) {
    const sku = skus.get(skuId);
    if (!sku) continue;
    const first = list[0];
    const key = `n${canonName(first.name)}`;
    let agg = items.get(key);
    if (!agg) {
      agg = {
        name: first.name,
        catalog: first.catalogName,
        revenue: 0,
        bookCost: 0,
        weightKg: 0,
        packages: 0,
        raw: 0,
        semi: 0,
        tare: 0,
        recipeCost: 0,
        hasRecipe: false,
      };
      items.set(key, agg);
    }
    let units = 0;
    for (const m of list) {
      agg.revenue = round2(agg.revenue + m.revenue);
      agg.bookCost = round2(agg.bookCost + m.cost);
      agg.weightKg += m.weightKg;
      agg.packages += m.packages;
      units += m.packages;
    }
    // Штучную рецептуру в граммах не раскрыть: qty_base там — штуки, а не масса.
    if (sku.dimension === 'count') continue;
    let recipe = recipeCache.get(sku.productId);
    if (!recipe) {
      recipe = expandRecipeCost(sku.productId, recipes, portionQty, costOf, 0, new Set(), usedMaterials);
      recipeCache.set(sku.productId, recipe);
    }
    if (!recipe.expanded) continue;
    agg.hasRecipe = true;
    expandedSkus += 1;
    if (sku.tareCost > 0) tareSkus += 1;
    // qty_base — граммы (мл) в одной упаковке: себестоимость упаковки по составу.
    agg.raw = round2(agg.raw + recipe.raw * sku.qtyBase * units);
    agg.semi = round2(agg.semi + recipe.semi * sku.qtyBase * units);
    agg.tare = round2(agg.tare + sku.tareCost * units);
    agg.recipeCost = round2(agg.raw + agg.semi + agg.tare);
  }

  const rows = [...items.values()]
    .filter((r) => r.hasRecipe && r.recipeCost > 0)
    .sort((a, b) => b.recipeCost - a.recipeCost)
    .slice(0, limit)
    .map((r) => ({
      name: r.name,
      catalog: r.catalog,
      soldKg: round3(r.weightKg),
      packages: r.packages,
      revenue: r.revenue,
      raw: r.raw,
      semi: r.semi,
      tare: r.tare,
      recipeCost: r.recipeCost,
      bookCost: r.bookCost,
      /** Расхождение теории и учтённой себестоимости: + значит «в фасовке задано больше». */
      diff: round2(r.recipeCost - r.bookCost),
      diffPct: r.bookCost > 0 ? round2(((r.recipeCost - r.bookCost) / r.bookCost) * 100) : null,
      shares: {
        raw: r.recipeCost > 0 ? round2((r.raw / r.recipeCost) * 100) : 0,
        semi: r.recipeCost > 0 ? round2((r.semi / r.recipeCost) * 100) : 0,
        tare: r.recipeCost > 0 ? round2((r.tare / r.recipeCost) * 100) : 0,
      },
    }));

  const soldSkus = bySku.size;
  const pricedMaterials = [...usedMaterials].filter((id) => costOf(id) > 0).length;
  const coverage = { ingredients: usedMaterials.size, priced: pricedMaterials };
  const gap = usedMaterials.size - pricedMaterials;
  const note = rows.length
    ? `Состав раскрыт у ${expandedSkus} из ${soldSkus} проданных фасовок. Средневзвешенная себестоимость задана для ${pricedMaterials} из ${usedMaterials.size} ингредиентов состава${
        gap > 0 ? `, поэтому себестоимость по составу занижена ещё на ${gap} позиций без приходной цены` : ''
      }. Тара — по справочнику упаковок (${
        tareSkus === 0 ? 'к фасовкам сейчас не привязана' : `привязана к ${tareSkus} фасовкам`
      }); труд и накладные расходы в CRM не ведутся.`
    : 'У проданных фасовок нет раскрытого состава (product_nodes) или средней себестоимости сырья — график не строим.';

  return { rows, note, coverage };
}

export interface ChartsOptions {
  from: string;
  to: string;
  storeId: number | null;
  catalogId: number | null;
}

export async function chartsReport(options: ChartsOptions): Promise<ChartsReport> {
  const { from, to, storeId, catalogId } = options;
  const gran = pickGranularity(from, to);
  const keys = bucketKeys(gran, from, to);
  const prev = previousPeriod(from, to);
  const lastYear = shiftYears({ from, to }, -1);
  const filters = { storeId, catalogId };

  const [measures, prevMeasures, lastYearMeasures, currency] = await Promise.all([
    salesMeasures({ from, to, ...filters }),
    salesMeasures({ ...prev, ...filters }),
    salesMeasures({ ...lastYear, ...filters }),
    currencySettings(),
  ]);

  const current = aggregate(measures, gran, keys);
  const previous = aggregate(prevMeasures, gran, bucketKeys(gran, prev.from, prev.to));
  const yearAgo = aggregate(lastYearMeasures, gran, bucketKeys(gran, lastYear.from, lastYear.to));

  // --- разрезы текущего периода: каталоги, магазины, позиции ---
  const index = new Map(keys.map((key, i) => [key, i]));
  const catalogAccs = new Map<string, { acc: PointAcc; name: string; color: string; icon: string; values: number[]; weights: number[] }>();
  const storeAccs = new Map<string, { acc: PointAcc; name: string }>();
  const itemAccs = new Map<string, { acc: PointAcc; name: string; catalog: string; color: string; icon: string; unit: string; values: number[] }>();

  for (const m of measures) {
    const key = bucketKey(gran, m.date);
    const i = index.get(key);

    const cKey = `c${m.catalogId ?? 0}`;
    let cat = catalogAccs.get(cKey);
    if (!cat) {
      cat = {
        acc: emptyAcc(),
        name: m.catalogName,
        color: m.catalogColor,
        icon: m.catalogIcon,
        values: keys.map(() => 0),
        weights: keys.map(() => 0),
      };
      catalogAccs.set(cKey, cat);
    }
    bump(cat.acc, m);
    if (i != null) {
      cat.values[i] = round2(cat.values[i] + m.revenue);
      cat.weights[i] = round3(cat.weights[i] + m.weightKg);
    }

    const sKey = `s${m.storeId}`;
    let store = storeAccs.get(sKey);
    if (!store) {
      store = { acc: emptyAcc(), name: m.storeName };
      storeAccs.set(sKey, store);
    }
    bump(store.acc, m);

    const nKey = `n${canonName(m.name)}`;
    let item = itemAccs.get(nKey);
    if (!item) {
      item = {
        acc: emptyAcc(),
        name: m.name,
        catalog: m.catalogName,
        color: m.catalogColor,
        icon: m.catalogIcon,
        unit: m.weightKg > 0 ? 'kg' : m.unit,
        values: keys.map(() => 0),
      };
      itemAccs.set(nKey, item);
    }
    bump(item.acc, m);
    if (i != null) item.values[i] = round2(item.values[i] + m.revenue);
  }

  const totalRevenue = current.totals.revenue;

  const catalogs = [...catalogAccs.entries()]
    .map(([key, c]) => {
      const point = accToPoint(key, gran, c.acc);
      return {
        key,
        name: c.name,
        color: c.color,
        icon: c.icon,
        revenue: point.revenue,
        cost: point.cost,
        profit: point.profit,
        weightKg: point.weightKg,
        packages: point.packages,
        orders: c.acc.orders.size,
        sharePct: totalRevenue > 0 ? round2((point.revenue / totalRevenue) * 100) : 0,
        values: c.values,
        weights: c.weights,
      };
    })
    .sort((a, b) => b.revenue - a.revenue);

  const stores = [...storeAccs.entries()]
    .map(([, s]) => {
      const point = accToPoint('store', gran, s.acc);
      return {
        name: s.name,
        revenue: point.revenue,
        cost: point.cost,
        profit: point.profit,
        weightKg: point.weightKg,
        packages: point.packages,
        orders: s.acc.orders.size,
        sharePct: totalRevenue > 0 ? round2((point.revenue / totalRevenue) * 100) : 0,
        marginPct: point.marginPct,
        markupPct: point.markupPct,
        avgCheck: s.acc.orders.size > 0 ? round2(point.revenue / s.acc.orders.size) : null,
      };
    })
    .sort((a, b) => b.revenue - a.revenue);

  // --- ABC / XYZ по элементам номенклатуры ---
  const abcByRevenue = classifyAbc(
    [...itemAccs.entries()].map(([key, it]) => ({ key, value: round2(it.acc.revenue) }))
  );
  const items: ChartItem[] = [...itemAccs.entries()]
    .map(([key, it]) => {
      const point = accToPoint(key, gran, it.acc);
      const cv = coefficientOfVariation(it.values);
      const selling = it.values.filter((v) => v > 0);
      const first = selling.length > 1 ? (it.values.find((v) => v > 0) as number) : 0;
      const last = selling.length > 1 ? ([...it.values].reverse().find((v) => v > 0) as number) : 0;
      return {
        key,
        name: it.name,
        catalog: it.catalog,
        color: it.color,
        icon: it.icon,
        unit: it.unit,
        revenue: point.revenue,
        cost: point.cost,
        profit: point.profit,
        marginPct: point.marginPct,
        markupPct: point.markupPct,
        sharePct: totalRevenue > 0 ? round2((point.revenue / totalRevenue) * 100) : 0,
        weightKg: point.weightKg,
        packages: point.packages,
        orders: it.acc.orders.size,
        values: it.values,
        cv,
        abcClass: abcByRevenue.get(key) ?? null,
        xyzClass: xyzClassOf(cv),
        trendPct: selling.length > 1 && first > 0 ? round2(((last - first) / first) * 100) : null,
      };
    })
    .sort((a, b) => b.revenue - a.revenue);

  let cum = 0;
  const cumulative = items.slice(0, 40).map((item) => {
    cum += Math.max(0, item.revenue);
    return {
      name: item.name,
      value: item.revenue,
      cumPct: totalRevenue > 0 ? round2((cum / totalRevenue) * 100) : 0,
      cls: item.abcClass ?? 'C',
    };
  });
  const abc = {
    classes: {
      A: classSummary(items.filter((i) => i.abcClass === 'A'), totalRevenue),
      B: classSummary(items.filter((i) => i.abcClass === 'B'), totalRevenue),
      C: classSummary(items.filter((i) => i.abcClass === 'C'), totalRevenue),
    },
    cumulative,
  };
  const xyz = {
    classes: {
      X: classSummary(items.filter((i) => i.xyzClass === 'X'), totalRevenue),
      Y: classSummary(items.filter((i) => i.xyzClass === 'Y'), totalRevenue),
      Z: classSummary(items.filter((i) => i.xyzClass === 'Z'), totalRevenue),
    },
    buckets: keys.length,
    classified: items.filter((i) => i.xyzClass != null).length,
  };
  const matrix: ChartsReport['matrix'] = [];
  for (const abcCls of ['A', 'B', 'C'] as const) {
    for (const xyzCls of ['X', 'Y', 'Z'] as const) {
      const list = items.filter((i) => i.abcClass === abcCls && i.xyzClass === xyzCls);
      matrix.push({
        abc: abcCls,
        xyz: xyzCls,
        count: list.length,
        revenue: round2(list.reduce((a, i) => a + i.revenue, 0)),
      });
    }
  }

  // --- склад, закупки и списания ---
  const [stock, aging, movements, breakdown, writeoffReasons, writeoffDays, purchaseRows, flow] = await Promise.all([
    stockRows(),
    agingRows(),
    movementDays(to),
    costBreakdownRows(measures, 12),
    pool
      .query<{ code: string; cost: number; qty: number; docs: number }>(
        `select coalesce(nullif(doc_type, ''), 'manual') as code,
                coalesce(sum(-qty * unit_cost), 0)::float8 as cost,
                coalesce(sum(-qty), 0)::float8 as qty,
                count(*)::int as docs
           from movements
          where type = 'writeoff' and created_at::date between $1::date and $2::date
          group by 1
          order by cost desc`,
        [from, to]
      )
      .then((r) => r.rows),
    pool
      .query<{ d: string; cost: number; qty: number; docs: number }>(
        `select to_char(created_at::date, 'YYYY-MM-DD') as d,
                coalesce(sum(-qty * unit_cost), 0)::float8 as cost,
                coalesce(sum(-qty), 0)::float8 as qty,
                count(*)::int as docs
           from movements
          where type = 'writeoff' and created_at::date between $1::date and $2::date
          group by 1
          order by 1`,
        [from, to]
      )
      .then((r) => r.rows),
    loadPurchases(from, to),
    flowRows(from, to),
  ]);

  const stockTotal = round2(stock.reduce((a, s) => a + s.value, 0));
  const byCategoryMap = new Map<string, ChartsReport['stock']['byCategory'][number]>();
  const quantities: Quantities = {};
  for (const s of stock) {
    const row = byCategoryMap.get(s.category) ?? { name: s.category, value: 0, qty: 0, quantities: {}, items: 0, belowMin: 0 };
    row.value = round2(row.value + s.value);
    addQty(quantities,s.unit,s.qty);
    addQty(row.quantities,s.unit,s.qty);
    row.qty = singleQty(row.quantities);
    row.items += 1;
    if (s.minStock > 0 && s.qty < s.minStock) row.belowMin += 1;
    byCategoryMap.set(s.category, row);
  }

  const agingOrder = ['0–7', '8–30', '31–60', '60+', ...(config.batch ? ['Не сверено','Будущий приход'] : [])];
  const agingTotals = new Map(agingOrder.map((label) => [label, { value: 0, qty: 0, items: 0, quantities: {} as Quantities }]));
  const agingByCategory = new Map<string, number[]>();
  for (const row of aging) {
    const i = agingOrder.indexOf(row.bucket);
    if (i < 0) continue;
    const t = agingTotals.get(row.bucket)!;
    t.value = round2(t.value + Number(row.value));
    t.qty = round3(t.qty + Number(row.qty));
    if (row.unit) addQty(t.quantities,row.unit,Number(row.qty));
    t.items += Number(row.items);
    const series = agingByCategory.get(row.category) ?? agingOrder.map(() => 0);
    series[i] = round2(series[i] + Number(row.value));
    agingByCategory.set(row.category, series);
  }

  // Динамика стоимости склада: stock — производная от movements, поэтому остаток на
  // любую дату восстанавливаем накопленной суммой Σ qty × unit_cost. Дни до начала
  // периода дают «остаток на начало», пустые бакеты наследуют closing предыдущего.
  const receiptOf = keys.map(() => 0);
  const expenseOf = keys.map(() => 0);
  const qtyDelta = keys.map(() => 0);
  let carriedValue = 0;
  let carriedQty = 0;
  for (const day of movements) {
    const idx = day.d < from ? undefined : index.get(bucketKey(gran, day.d));
    const valueDelta = Number(day.receiptValue) + Number(day.writeoffValue);
    const qtyDay = Number(day.receiptQty) + Number(day.writeoffQty) + Number(day.adjustQty);
    if (idx == null) {
      carriedValue += valueDelta;
      carriedQty += qtyDay;
      continue;
    }
    receiptOf[idx] = round2(receiptOf[idx] + Number(day.receiptValue));
    expenseOf[idx] = round2(expenseOf[idx] - Number(day.writeoffValue));
    qtyDelta[idx] = round3(qtyDelta[idx] + qtyDay);
  }
  let runningValue = carriedValue;
  let runningQty = carriedQty;
  const trend = keys.map((key, i) => {
    const open = round2(runningValue);
    const openQty = round3(runningQty);
    runningValue += receiptOf[i] - expenseOf[i];
    runningQty += qtyDelta[i];
    return {
      key,
      label: bucketLabel(gran, key),
      opening: open,
      receipts: receiptOf[i],
      writeoffs: expenseOf[i],
      closing: round2(runningValue),
      qty: round3(runningQty),
      openingQty: openQty,
    };
  });
  const bucketDays = gran === 'month' ? 30 : gran === 'week' ? 7 : 1;

  return buildReport({
    from,
    to,
    prev,
    lastYear,
    currency: currency.symbol,
    gran,
    keys,
    current,
    previous,
    yearAgo,
    catalogs,
    stores,
    items,
    abc,
    xyz,
    matrix,
    breakdown,
    stock,
    stockTotal,
    byCategoryMap,
    aging,
    agingOrder,
    quantities, agingTotals,
    agingByCategory,
    movements,
    trend,
    bucketDays,
    writeoffReasons,
    writeoffDays,
    purchaseRows,
    flow,
  });
}

/** Приход и списание по видам сырья: топ позиций по денежному обороту за период. */
async function flowRows(
  from: string,
  to: string
): Promise<ChartsReport['stock']['flow']> {
  const { rows } = await pool.query<ChartsReport['stock']['flow'][number]>(
    `select m.name, u.code as unit, coalesce(c.name, 'Без категории') as category,
            coalesce(sum(mv.qty) filter (where mv.type = 'receipt'), 0)::float8 as "receivedQty",
            coalesce(sum(mv.qty * mv.unit_cost) filter (where mv.type = 'receipt'), 0)::float8 as "receivedValue",
            coalesce(-sum(mv.qty) filter (where mv.type = 'writeoff'), 0)::float8 as "writtenQty",
            coalesce(-sum(mv.qty * mv.unit_cost) filter (where mv.type = 'writeoff'), 0)::float8 as "writtenValue"
       from movements mv
       join materials m on m.id = mv.product_id
       join units u on u.id = m.unit_id
       left join material_categories c on c.id = m.category_id
      where mv.created_at::date between $1::date and $2::date
      group by 1, 2, 3
      order by (coalesce(sum(mv.qty * mv.unit_cost) filter (where mv.type = 'receipt'), 0)
              + coalesce(-sum(mv.qty * mv.unit_cost) filter (where mv.type = 'writeoff'), 0)) desc
      limit 12`,
    [from, to]
  );
  return rows;
}

/** Нулевая точка для парной оси: периода сравнения короче, чем текущий. */
function emptyPoint(key: string, gran: Granularity): ChartPoint {
  return accToPoint(key, gran, emptyAcc());
}

/**
 * Ряды сравнения выравниваются по индексу текущей оси: «неделя 1 к неделе 1»,
 * «месяц к месяцу». Длинный ряд уссекается, короткий — дополняется нулями,
 * иначе групповой график показал бы сдвинутые периоды.
 */
function alignPoints(points: ChartPoint[], keys: string[], gran: Granularity): ChartPoint[] {
  return keys.map((key, i) => points[i] ?? emptyPoint(key, gran));
}

/** Оборачиваемость: списания ÷ средний остаток, и дни хранения. */
function turnoverRows(trend: ChartsReport['stock']['trend'], bucketDays: number) {
  return trend.map((t) => {
    const avgStock = round2((t.opening + t.closing) / 2);
    const turns = avgStock > 0 && t.writeoffs > 0 ? round2(t.writeoffs / avgStock) : null;
    return {
      key: t.key,
      label: t.label,
      cogs: t.writeoffs,
      avgStock,
      turns,
      days: turns != null && turns > 0 ? round2(bucketDays / turns) : null,
    };
  });
}

interface PurchaseRows {
  months: { key: string; net: number; docs: number; items: number }[];
  suppliers: { name: string; net: number; docs: number; items: number }[];
  categories: { name: string; net: number; docs: number }[];
  prices: {
    id: number;
    name: string;
    unit: string;
    category: string;
    key: string;
    price: number;
    qty: number;
    spend: number;
    docs: number;
  }[];
}

/** Закупочные агрегаты одним заходом: месяцы, поставщики, категории и цены по накладным. */
async function loadPurchases(from: string, to: string): Promise<PurchaseRows> {
  const [months, suppliers, categories, prices] = await Promise.all([
    pool.query<{ key: string; net: number; docs: number; items: number }>(
      `select to_char(w.doc_date, 'YYYY-MM') as key,
              coalesce(sum(i.qty * i.price), 0)::float8 as net,
              count(distinct w.id)::int as docs,
              count(*)::int as items
         from waybill_items i
         join waybills w on w.id = i.waybill_id and w.status <> 'reversed'
        where w.doc_date between $1::date and $2::date
        group by 1
        order by 1`,
      [from, to]
    ),
    pool.query<{ name: string; net: number; docs: number; items: number }>(
      `select coalesce(nullif(btrim(w.supplier), ''), 'Без поставщика') as name,
              coalesce(sum(i.qty * i.price), 0)::float8 as net,
              count(distinct w.id)::int as docs,
              count(*)::int as items
         from waybill_items i
         join waybills w on w.id = i.waybill_id and w.status <> 'reversed'
        where w.doc_date between $1::date and $2::date
        group by 1
        order by net desc`,
      [from, to]
    ),
    pool.query<{ name: string; net: number; docs: number }>(
      `select coalesce(nullif(c.name, ''), 'Без категории') as name,
              coalesce(sum(i.qty * i.price), 0)::float8 as net,
              count(distinct w.id)::int as docs
         from waybill_items i
         join waybills w on w.id = i.waybill_id and w.status <> 'reversed'
         join materials m on m.id = i.product_id
         left join material_categories c on c.id = m.category_id
        where w.doc_date between $1::date and $2::date
        group by 1
        order by net desc`,
      [from, to]
    ),
    pool.query<PurchaseRows['prices'][number]>(
      `select m.id, m.name, u.code as unit,
              coalesce(nullif(c.name, ''), 'Без категории') as category,
              to_char(w.doc_date, 'YYYY-MM') as key,
              coalesce(sum(i.qty * i.price), 0)::float8 as spend,
              coalesce(sum(coalesce(i.stock_qty,i.qty)), 0)::float8 as qty,
              count(distinct w.id)::int as docs,
              coalesce(sum(i.qty * i.price) / nullif(sum(coalesce(i.stock_qty,i.qty)), 0), 0)::float8 as price
         from waybill_items i
         join waybills w on w.id = i.waybill_id and w.status <> 'reversed'
         join materials m on m.id = i.product_id
         join units u on u.id = m.unit_id
         left join material_categories c on c.id = m.category_id
        where w.doc_date between $1::date and $2::date and m.unit_id=coalesce(i.stock_unit_id,i.unit_id)
        group by 1, 2, 3, 4, 5
        order by m.id, key`,
      [from, to]
    ),
  ]);
  return {
    months: months.rows,
    suppliers: suppliers.rows,
    categories: categories.rows,
    prices: prices.rows.map((r) => ({ ...r, id: Number(r.id) })),
  };
}

interface BuildInput {
  from: string;
  to: string;
  prev: { from: string; to: string };
  lastYear: { from: string; to: string };
  currency: string;
  gran: Granularity;
  keys: string[];
  current: { points: ChartPoint[]; totals: ChartPoint };
  previous: { points: ChartPoint[]; totals: ChartPoint };
  yearAgo: { points: ChartPoint[]; totals: ChartPoint };
  catalogs: ChartsReport['catalogs'];
  stores: ChartsReport['stores'];
  items: ChartItem[];
  abc: ChartsReport['abc'];
  xyz: ChartsReport['xyz'];
  matrix: ChartsReport['matrix'];
  breakdown: { rows: ChartsReport['costBreakdown']; note: string; coverage: ChartsReport['costCoverage'] };
  stock: StockRow[];
  stockTotal: number;
  byCategoryMap: Map<string, ChartsReport['stock']['byCategory'][number]>;
  aging: { category: string; bucket: string; qty: number; value: number; items: number }[];
  agingOrder: string[];
  quantities: Quantities;
  agingTotals: Map<string, { value: number; qty: number; items: number; quantities: Quantities }>;
  agingByCategory: Map<string, number[]>;
  movements: DayMovement[];
  trend: ChartsReport['stock']['trend'];
  bucketDays: number;
  writeoffReasons: { code: string; cost: number; qty: number; docs: number }[];
  writeoffDays: { d: string; cost: number; qty: number; docs: number }[];
  purchaseRows: PurchaseRows;
  flow: ChartsReport['stock']['flow'];
}

/** Собираем финальный ответ: оставшиеся производные ряды и подписи. */
function buildReport(input: BuildInput): ChartsReport {
  const {
    from, to, prev, lastYear, currency, gran, keys, current, previous, yearAgo, catalogs, stores, items, abc, xyz, matrix,
    breakdown, stock, stockTotal, byCategoryMap, agingOrder, agingTotals, agingByCategory, movements, trend,
    bucketDays, writeoffReasons, writeoffDays, purchaseRows, flow,
  } = input;

  const purchaseTotal = round2(purchaseRows.months.reduce((a, r) => a + Number(r.net), 0));
  const purchaseDocs = purchaseRows.months.reduce((a, r) => a + Number(r.docs), 0);
  const monthKeys = bucketKeys('month', `${from.slice(0, 7)}-01`, to);
  const priceMonthKeys = [...new Set(purchaseRows.prices.map((r) => r.key))].sort();

  const spendByMaterial = new Map<number, number>();
  for (const row of purchaseRows.prices) {
    spendByMaterial.set(row.id, round2((spendByMaterial.get(row.id) ?? 0) + Number(row.spend)));
  }
  const priceTrend = [...spendByMaterial.entries()]
    .sort((a, b) => b[1] - a[1])
    .slice(0, 8)
    .map(([id, spend]) => {
      const rows = purchaseRows.prices.filter((r) => r.id === id);
      const head = rows[0];
      return {
        name: head?.name ?? '',
        unit: head?.unit ?? '',
        category: head?.category ?? 'Без категории',
        spend,
        points: priceMonthKeys.map((key) => {
          const row = rows.find((r) => r.key === key);
          return {
            key,
            label: bucketLabel('month', key),
            price: row ? round2(Number(row.price)) : 0,
            qty: row ? round3(Number(row.qty)) : 0,
            spend: row ? round2(Number(row.spend)) : 0,
            docs: row ? Number(row.docs) : 0,
          };
        }),
      };
    });

  const writeoffTotal = round2(writeoffReasons.reduce((a, r) => a + Number(r.cost), 0));
  const writeoffByKey = new Map<string, { cost: number; qty: number; docs: number }>();
  for (const row of writeoffDays) {
    const key = bucketKey(gran, row.d);
    const acc = writeoffByKey.get(key) ?? { cost: 0, qty: 0, docs: 0 };
    acc.cost = round2(acc.cost + Number(row.cost));
    acc.qty = round3(acc.qty + Number(row.qty));
    acc.docs += Number(row.docs);
    writeoffByKey.set(key, acc);
  }

  return {
    from,
    to,
    currency,
    granularity: gran,
    points: current.points,
    previous: { from: prev.from, to: prev.to, points: alignPoints(previous.points, keys, gran) },
    lastYear: { from: lastYear.from, to: lastYear.to, points: alignPoints(yearAgo.points, keys, gran) },
    totals: current.totals,
    previousTotals: previous.totals,
    lastYearTotals: yearAgo.totals,
    catalogs,
    stores,
    items,
    abc,
    xyz,
    matrix,
    costBreakdown: breakdown.rows,
    costBreakdownNote: breakdown.note,
    costCoverage: breakdown.coverage,
    stock: {
      asOf: config.batch ? new Intl.DateTimeFormat('sv-SE',{timeZone:'Europe/Belgrade'}).format(new Date()) : iso(new Date()),
      total: stockTotal,
      quantities: input.quantities,
      totalQty: singleQty(input.quantities),
      tracked: stock.filter((s) => Number(s.qty) !== 0).length,
      byCategory: [...byCategoryMap.values()].sort((a, b) => b.value - a.value),
      belowMin: stock
        .filter((s) => s.minStock > 0 && s.qty < s.minStock)
        .slice(0, 20)
        .map((s) => ({ name: s.name, qty: round3(s.qty), min: round3(s.minStock), unit: s.unit, value: round2(s.value) })),
      aging: {
        buckets: agingOrder.map((label) => {
          const t = agingTotals.get(label)!;
          return { label, value: t.value, quantities: t.quantities, qty: config.batch ? singleQty(t.quantities) : t.qty, items: t.items };
        }),
        byCategory: [...agingByCategory.entries()]
          .map(([name, values]) => ({ name, values }))
          .sort((a, b) => b.values.reduce((x, y) => x + y, 0) - a.values.reduce((x, y) => x + y, 0)),
        allocated: round2(agingOrder.reduce((a, label) => a + (agingTotals.get(label)?.value ?? 0), 0)),
        total: stockTotal,
      },
      trend,
      turnover: turnoverRows(trend, bucketDays),
      flow,
      movements: movements.length,
      firstMovement: movements.length ? movements[0].d : null,
    },
    purchases: {
      months: monthKeys.map((key) => {
        const row = purchaseRows.months.find((r) => r.key === key);
        return {
          key,
          label: bucketLabel('month', key),
          net: row ? round2(Number(row.net)) : 0,
          docs: row ? Number(row.docs) : 0,
          items: row ? Number(row.items) : 0,
        };
      }),
      total: purchaseTotal,
      docs: purchaseDocs,
      suppliers: purchaseRows.suppliers.map((r) => ({
        name: r.name,
        net: round2(Number(r.net)),
        docs: Number(r.docs),
        items: Number(r.items),
        sharePct: purchaseTotal > 0 ? round2((Number(r.net) / purchaseTotal) * 100) : 0,
      })),
      categories: purchaseRows.categories.map((r) => ({
        name: r.name,
        net: round2(Number(r.net)),
        docs: Number(r.docs),
        sharePct: purchaseTotal > 0 ? round2((Number(r.net) / purchaseTotal) * 100) : 0,
      })),
      priceTrend,
      periods: priceMonthKeys.map((key) => ({ key, label: bucketLabel('month', key) })),
    },
    writeoffs: {
      buckets: keys
        .filter((key) => writeoffByKey.has(key))
        .map((key) => {
          const acc = writeoffByKey.get(key) as { cost: number; qty: number; docs: number };
          return { key, label: bucketLabel(gran, key), cost: acc.cost, qty: acc.qty, docs: acc.docs };
        }),
      reasons: writeoffReasons.map((r) => ({
        code: r.code,
        label: reasonLabel(r.code),
        cost: round2(Number(r.cost)),
        qty: round3(Number(r.qty)),
        docs: Number(r.docs),
        sharePct: writeoffTotal > 0 ? round2((Number(r.cost) / writeoffTotal) * 100) : 0,
      })),
      total: writeoffTotal,
    },
    unavailable: UNAVAILABLE_CHARTS,
  };
}

/**
 * Пункты техзадания, которые нельзя посчитать честно: в CRM нет соответствующих
 * данных. Показываем их списком, чтобы «нет графика» не выглядело забытым.
 */
export const UNAVAILABLE_CHARTS: ChartsReport['unavailable'] = [
  {
    title: 'Структура расходов (Cost Structure)',
    spec: '1.2 · №2 · P0',
    reason: 'Нет учёта операционных расходов: зарплата, аренда, коммунальные и транспорт в CRM не заводятся. Есть только себестоимость сырья.',
  },
  {
    title: 'План / факт (Budget vs Actual)',
    spec: '1.4 · №4 · P1',
    reason: 'Нет плановых значений по месяцам и позициям — сравнивать факт не с чем.',
  },
  {
    title: 'Денежный поток (Cash Flow)',
    spec: '1.5 · №5 · P1',
    reason: 'CRM не хранит поступления и платежи: заказы и накладные не связаны с движением денег.',
  },
  {
    title: 'Точка безубыточности (Break-even)',
    spec: '1.6 · №6 · P1',
    reason: 'Нужны постоянные затраты (аренда, оклады) — они не ведутся.',
  },
  {
    title: 'Норматив и факт расхода сырья (Standard vs Actual)',
    spec: '2.2 · №9 · P0',
    reason: 'Фактический расход по ингредиентам не фиксируется: списание по доставке — ручная операция общей суммой, партионного учёта расхода нет.',
  },
  {
    title: 'Анализ выхода продукции (Yield)',
    spec: '2.3 · №10 · P0',
    reason: 'Нет учёта выпуска готовой продукции: массы до и после обработки не регистрируются, есть только норматив потерь в составе.',
  },
  {
    title: 'Эффективность производства (Efficiency)',
    spec: '2.6 · №13 · P1',
    reason: 'Нет смен, трудозатрат и планового выпуска — считать производительность не из чего.',
  },
  {
    title: 'Загрузка мощностей (Capacity)',
    spec: '2.7 · №14 · P2',
    reason: 'Нет справочника оборудования и доступной мощности.',
  },
  {
    title: 'Складские расхождения (Inventory Variance)',
    spec: '3.4 · №18 · P1',
    reason: 'Нет инвентаризаций: фактические остатки не сверяются с учётными, расхождений в данных нет.',
  },
  {
    title: 'Ценовая эластичность (Price Elasticity)',
    spec: '5.6 · №27 · P2',
    reason: 'Нужна история цен: в фасовке хранится текущая цена, снимков цены по датам нет — пару «цена — объём» за время не построить.',
  },
  {
    title: 'Корреляционная матрица KPI',
    spec: '6.1 · №29 · P2',
    reason: 'Нужна длинная согласованная история закупочных и складских показателей; на коротком ряде корреляция была бы ложью.',
  },
  {
    title: 'Прогноз выручки и спроса (Forecast)',
    spec: '6.2–6.3 · №30 · P2',
    reason: 'Прогноз с доверительным интервалом требует больше истории и сезонности, чем есть; честную модель построить нельзя.',
  },
  {
    title: 'Анализ отклонений (Variance)',
    spec: '6.4 · №31 · P1',
    reason: 'Нет плана и нормативного расхода — разложить отклонение на влияние цены, количества и расхода нечем.',
  },
];
