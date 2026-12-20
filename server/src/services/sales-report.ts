/**
 * Отчёт по продажам (отгрузкам) за период по сохранённым заказам магазинов.
 *
 * Одна и та же выборка строк заказов сворачивается по выбранному разрезу:
 *   items    — позиция (фасовка) со средней ценой, количеством в её единице,
 *              выручкой, себестоимостью, валовой прибылью, наценкой и долей выручки;
 *   stores   — магазины;
 *   catalogs — каталоги продукции («концепции» в кассовых отчётах);
 *   months   — месяцы доставки.
 *
 * Количество считается той же функцией reportQuantity, что и в Otpremnica:
 * кг/л/шт/порц. по базе цены фасовки. На пилоте выданные документы берут
 * цены из снимка, черновики из текущей карточки. Раздел доступен офису.
 */
import { accountingLines } from './accounting-lines';
import { pool } from '../db';
import { LABOR_MONTHLY_HOURS, laborSettings } from './settings';
import { reportQuantity, type Dimension, type PriceBasis, type ReportUnit } from './order-report';

export type SalesReportGroup = 'items' | 'stores' | 'catalogs' | 'months' | 'monthly';

export interface SalesReportRow {
  /** Стабильный ключ строки (id фасовки / магазина / каталога / месяц). */
  key: string;
  name: string;
  /** Вторая строка подписи: каталог у позиции, код у магазина. */
  note: string;
  /** Цвет и иконка каталога (для позиций и каталогов). */
  color: string;
  icon: string;
  /** Единица количества у позиций; null — количество в упаковках. */
  unit: ReportUnit | null;
  /**
   * Количество в единицах позиции (разрез «позиции») или вес в кг
   * (месячная выгрузка — как в кассовом отчёте).
   */
  qty: number | null;
  /** Количество упаковок. */
  packages: number;
  /** Вес строки в кг; штучные позиции без веса дают 0. */
  weightKg: number;
  orders: number;
  /** Сколько разных позиций в строке. */
  positions: number;
  /** Средняя цена за единицу позиции (в месячной выгрузке — за кг). */
  avgPrice: number | null;
  revenue: number;
  cost: number;
  /** Валовая прибыль по строкам с заданной себестоимостью; null — таких строк нет. */
  profit: number | null;
  /** Наценка, % (прибыль / себестоимость). */
  markupPct: number | null;
  /** Доля выручки строки в общей выручке периода, %. */
  sharePct: number;
  /** В строке есть позиции без себестоимости — прибыль посчитана без них. */
  missingCost: boolean;
}

export interface SalesReportTotals {
  revenue: number;
  cost: number;
  profit: number | null;
  markupPct: number | null;
  packages: number;
  /** Общий вес отгруженной продукции в кг (объём 1 л = 1 кг; штучные без веса — 0). */
  weightKg: number;
  orders: number;
  positions: number;
  /** Выручка позиций с заданной себестоимостью — база для прибыли. */
  costedRevenue: number;
  /** Выручка позиций без себестоимости. */
  missingRevenue: number;
  /** Сколько разных фасовок продано без себестоимости. */
  missingPositions: number;
  /** Сколько разных фасовок с нулевой ценой (выручка по ним нулевая). */
  missingPricePositions: number;
}

export interface SalesReport {
  from: string;
  to: string;
  by: SalesReportGroup;
  rows: SalesReportRow[];
  totals: SalesReportTotals;
  /** Проданные за период позиции без себестоимости и/или без цены — для быстрого исправления. */
  attention: SalesReportAttentionRow[];
  /** Итоги такого же периода непосредственно перед текущим (для динамики). */
  previous?: { from: string; to: string; totals: SalesReportTotals };
}

/** Позиция, которой не хватает цены или себестоимости (в рамках периода и фильтров). */
export interface SalesReportAttentionRow {
  packagingId: number;
  name: string;
  /** Каталог позиции. */
  note: string;
  unit: ReportUnit;
  /** Продано в единицах позиции (кг/л/шт/порц.). */
  qty: number;
  packages: number;
  revenue: number;
  /** Текущая цена и себестоимость за единицу позиции. */
  price: number;
  cost: number;
  missingCost: boolean;
  missingPrice: boolean;
}

interface RawRow {
  orderId: number;
  month: string;
  date: string;
  storeId: number;
  storeCode: string;
  storeName: string;
  catalogId: number | null;
  catalogName: string | null;
  catalogColor: string | null;
  catalogIcon: string | null;
  productId: number;
  packagingId: number;
  productName: string;
  packagingName: string;
  dimension: Dimension;
  laborHours: number | null;
  priceBasis: PriceBasis;
  qtyBase: number;
  price: number;
  cost: number;
  qty: number;
}

interface Acc {
  key: string;
  name: string;
  note: string;
  color: string;
  icon: string;
  unit: ReportUnit | null;
  qty: number;
  packages: number;
  weightKg: number;
  orders: Set<number>;
  positions: Set<number>;
  revenue: number;
  cost: number;
  costedRevenue: number;
}

function round2(n: number): number {
  return Math.round((n + Number.EPSILON) * 100) / 100;
}

function round3(n: number): number {
  return Math.round((n + Number.EPSILON) * 1000) / 1000;
}

/** Сдвиг даты YYYY-MM-DD на дни (в UTC, без переходов на летнее время). */
function addDays(value: string, delta: number): string {
  const d = new Date(`${value}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() + delta);
  return d.toISOString().slice(0, 10);
}

/**
 * Предыдущий период для сравнения: для целого месяца — прошлый календарный месяц,
 * для целого года — прошлый год, иначе такой же по длине отрезок перед текущим.
 */
export function previousPeriod(from: string, to: string): { from: string; to: string } {
  const f = new Date(`${from}T00:00:00Z`);
  const t = new Date(`${to}T00:00:00Z`);
  const monthStart = f.getUTCDate() === 1;
  const lastDay = new Date(Date.UTC(t.getUTCFullYear(), t.getUTCMonth() + 1, 0)).getUTCDate();
  const monthEnd = t.getUTCDate() === lastDay;
  const sameMonth = f.getUTCFullYear() === t.getUTCFullYear() && f.getUTCMonth() === t.getUTCMonth();

  if (monthStart && monthEnd && sameMonth) {
    return {
      from: new Date(Date.UTC(f.getUTCFullYear(), f.getUTCMonth() - 1, 1)).toISOString().slice(0, 10),
      to: new Date(Date.UTC(f.getUTCFullYear(), f.getUTCMonth(), 0)).toISOString().slice(0, 10),
    };
  }
  const wholeYear =
    monthStart && monthEnd && f.getUTCMonth() === 0 && t.getUTCMonth() === 11 &&
    f.getUTCFullYear() === t.getUTCFullYear();
  if (wholeYear) {
    return { from: `${f.getUTCFullYear() - 1}-01-01`, to: `${f.getUTCFullYear() - 1}-12-31` };
  }

  const days = (t.getTime() - f.getTime()) / 86_400_000 + 1;
  const prevTo = addDays(from, -1);
  return { from: addDays(prevTo, -(days - 1)), to: prevTo };
}

/** Канонический вид названия: без регистра, «ё» и служебных знаков — для сравнения и склейки. */
export function canonName(value: string): string {
  return value
    .toLowerCase()
    .replace(/ё/g, 'е')
    .replace(/[^\p{L}\p{N}]+/gu, '');
}

/**
 * Подпись позиции: рецептура и, если задано, размер фасовки.
 * Если размер уже есть в названии рецептуры («Спаржа 250г» + «250 г»),
 * второй раз его не повторяем — как в кассовой номенклатуре.
 */
function itemName(row: RawRow): string {
  const pack = row.packagingName.trim();
  const product = row.productName.trim();
  if (!pack) return product;
  const packKey = canonName(pack);
  if (!packKey || canonName(product).includes(packKey)) return product;
  return pack !== product ? `${product} · ${pack}` : product;
}

function accFor(m: SalesMeasure, by: SalesReportGroup): Acc {
  const base = {
    note: '',
    color: '',
    icon: '',
    unit: null as ReportUnit | null,
    qty: 0,
    packages: 0,
    weightKg: 0,
    orders: new Set<number>(),
    positions: new Set<number>(),
    revenue: 0,
    cost: 0,
    costedRevenue: 0,
  };
  if (by === 'items') {
    return {
      ...base,
      key: `p${m.packagingId}`,
      name: m.name,
      note: m.catalogName,
      color: m.catalogColor,
      icon: m.catalogIcon,
    };
  }
  if (by === 'stores') {
    return {
      ...base,
      key: `s${m.storeId}`,
      name: m.storeName,
    };
  }
  if (by === 'catalogs') {
    return {
      ...base,
      key: `c${m.catalogId ?? 0}`,
      name: m.catalogName,
      color: m.catalogColor,
      icon: m.catalogIcon,
    };
  }
  if (by === 'monthly') {
    // Как в кассовом отчёте: одна строка на элемент номенклатуры, даже если
    // у него несколько дублей-фасовок с одинаковым названием.
    return {
      ...base,
      key: `n${canonName(m.name)}`,
      name: m.name,
      note: m.catalogName,
      color: m.catalogColor,
      icon: m.catalogIcon,
    };
  }
  return {
    ...base,
    key: `m${m.month}`,
    name: m.month,
  };
}

/** Строка заказа в измеренном виде: количество, деньги, вес — один раз на весь отчёт. */
export interface SalesMeasure {
  orderId: number;
  /** Месяц доставки: YYYY-MM. */
  month: string;
  date: string;
  storeId: number;
  storeName: string;
  catalogId: number | null;
  catalogName: string;
  catalogColor: string;
  catalogIcon: string;
  /** Рецептура (products.id), к которой привязана фасовка. */
  productId: number;
  packagingId: number;
  /** Элемент номенклатуры (рецептура + размер фасовки). */
  name: string;
  /** Единица измерения количества: кг/л/шт/порц. */
  unit: ReportUnit;
  /** Количество в единице позиции (по той же reportQuantity, что и Otpremnica). */
  qty: number;
  /** Количество упаковок. */
  packages: number;
  /** Вес отгруженного в кг (объём 1 л = 1 кг); штучное без веса даёт 0. */
  weightKg: number;
  revenue: number;
  cost: number;
  /** У фасовки задана себестоимость (иначе прибыль по строке не считается). */
  costed: boolean;
  /** Человеко-часы и стоимость труда по строке (по рецептуре и зарплате из настроек). */
  laborHours: number;
  laborCost: number;
  laborKnown: boolean;
  /** Текущие цена и себестоимость единицы фасовки. */
  price: number;
  costPrice: number;
}

/**
 * Единая метрика продаж CRM: выборка строк заказов + измерение каждой строки.
 * На ней держатся и разрезы отчётов (salesReport), и месячная выгрузка, и графики,
 * чтобы одна и та же выручка или себестоимость не считалась по-разному в разных местах.
 */
export async function salesMeasures(options: {
  from: string;
  to: string;
  storeId: number | null;
  catalogId: number | null;
  issuedOnly?: boolean;
}): Promise<SalesMeasure[]> {
  const { rows } = await pool.query<RawRow>(
    `select o.id as "orderId",
            to_char(o.delivery_date, 'YYYY-MM') as month,
            to_char(o.delivery_date, 'YYYY-MM-DD') as date,
            s.id as "storeId", s.code as "storeCode", s.name as "storeName",
            i.catalog_id as "catalogId", i.catalog_name as "catalogName",
            i.catalog_color as "catalogColor", c.icon as "catalogIcon",
            i.packaging_id as "packagingId", i.product_id as "productId",
            i.name as "productName", i.pack_name as "packagingName", i.dimension,
            i.price_basis as "priceBasis", i.qty_base as "qtyBase",
            i.price, i.cost_price as cost, tc.labor_hours::float8 as "laborHours", i.qty
       from store_orders o
       join stores s on s.id = o.store_id
       join ${accountingLines()}
       left join products tc on tc.id=i.product_id
       left join product_catalogs c on c.id=i.catalog_id
      where o.delivery_date between $1::date and $2::date
        ${options.issuedOnly ? 'and i.issued' : ''}
        and ($3::int is null or o.store_id = $3)
        and ($4::int is null or i.catalog_id = $4)`,
    [options.from, options.to, options.storeId, options.catalogId]
  );

  const salary = await laborSettings();
  const hourlyRate = salary.monthlySalary > 0 ? salary.monthlySalary / LABOR_MONTHLY_HOURS : 0;

  return rows.map((row) => {
    const { unit, qty } = reportQuantity(row.qty, row.qtyBase, row.priceBasis, row.dimension);
    const weightKg = row.dimension === 'count' ? 0 : Math.round(row.qty * row.qtyBase) / 1000;
    const laborOutput = row.dimension === 'count' ? row.qty * row.qtyBase : weightKg;
    const laborHours = Number(row.laborHours ?? 0) > 0
      ? Number(row.laborHours) * laborOutput
      : 0;
    return {
      orderId: row.orderId,
      month: row.month,
      date: row.date,
      storeId: row.storeId,
      storeName: row.storeName,
      catalogId: row.catalogId,
      catalogName: row.catalogName ?? 'Без каталога',
      catalogColor: row.catalogColor ?? '',
      catalogIcon: row.catalogIcon ?? '',
      packagingId: row.packagingId,
      productId: row.productId,
      name: itemName(row),
      unit,
      qty,
      packages: row.qty,
      // Вес — по количеству упаковок и весу упаковки; объём считаем как 1 л = 1 кг.
      weightKg,
      revenue: round2(qty * row.price),
      cost: round2(qty * row.cost),
      costed: row.cost > 0,
      laborHours,
      laborCost: Math.round(laborHours * hourlyRate * 100) / 100,
      laborKnown: laborHours > 0,
      price: row.price,
      costPrice: row.cost,
    };
  });
}

export async function salesReport(options: {
  from: string;
  to: string;
  by: SalesReportGroup;
  storeId: number | null;
  catalogId: number | null;
  /** true — посчитать ещё и итоги такого же предыдущего периода. */
  compare?: boolean;
  issuedOnly?: boolean;
}): Promise<SalesReport> {
  const { from, to, by, storeId, catalogId } = options;

  const measures = await salesMeasures(options);

  const groups = new Map<string, Acc>();
  const attention = new Map<number, SalesReportAttentionRow>();
  const orders = new Set<number>();
  const positions = new Set<number>();
  const missingPositions = new Set<number>();
  const missingPricePositions = new Set<number>();
  let revenue = 0;
  let cost = 0;
  let costedRevenue = 0;
  let missingRevenue = 0;
  let packages = 0;
  let weightKg = 0;

  for (const m of measures) {
    // Ключ группы зависит от разреза: фасовка, магазин, каталог, месяц
    // или элемент номенклатуры (месячная выгрузка).
    const groupKey = by === 'items'
      ? `p${m.packagingId}`
      : by === 'stores'
        ? `s${m.storeId}`
        : by === 'catalogs'
          ? `c${m.catalogId ?? 0}`
          : by === 'monthly'
            ? `n${canonName(m.name)}`
            : `m${m.month}`;
    let acc = groups.get(groupKey);
    if (!acc) {
      acc = accFor(m, by);
      if (by === 'items' || by === 'monthly') acc.unit = m.unit;
      groups.set(groupKey, acc);
    }

    if (by === 'items' || by === 'monthly') {
      acc.qty += m.qty;
      if (!acc.unit) acc.unit = m.unit;
    }
    acc.packages += m.packages;
    acc.weightKg += m.weightKg;
    acc.orders.add(m.orderId);
    acc.positions.add(m.packagingId);
    acc.revenue = round2(acc.revenue + m.revenue);
    acc.cost = round2(acc.cost + m.cost);
    if (m.costed) acc.costedRevenue = round2(acc.costedRevenue + m.revenue);

    orders.add(m.orderId);
    positions.add(m.packagingId);
    packages += m.packages;
    weightKg += m.weightKg;
    revenue = round2(revenue + m.revenue);
    cost = round2(cost + m.cost);
    if (m.costed) costedRevenue = round2(costedRevenue + m.revenue);
    else {
      missingPositions.add(m.packagingId);
      missingRevenue = round2(missingRevenue + m.revenue);
    }
    if (m.price <= 0) missingPricePositions.add(m.packagingId);

    // Позиции, которые нужно исправить: без цены и/или без себестоимости.
    if (m.costPrice <= 0 || m.price <= 0) {
      let fix = attention.get(m.packagingId);
      if (!fix) {
        fix = {
          packagingId: m.packagingId,
          name: m.name,
          note: m.catalogName,
          unit: m.unit,
          qty: 0,
          packages: 0,
          revenue: 0,
          price: m.price,
          cost: m.costPrice,
          missingCost: m.costPrice <= 0,
          missingPrice: m.price <= 0,
        };
        attention.set(m.packagingId, fix);
      }
      fix.qty = round3(fix.qty + m.qty);
      fix.packages += m.packages;
      fix.revenue = round2(fix.revenue + m.revenue);
      fix.missingCost = fix.missingCost || m.costPrice <= 0;
      fix.missingPrice = fix.missingPrice || m.price <= 0;
    }
  }

  const totalsProfit = costedRevenue > 0 ? round2(costedRevenue - cost) : null;
  const totals: SalesReportTotals = {
    revenue,
    cost,
    profit: totalsProfit,
    markupPct: totalsProfit != null && cost > 0 ? round2((totalsProfit / cost) * 100) : null,
    packages,
    weightKg: round3(weightKg),
    orders: orders.size,
    positions: positions.size,
    costedRevenue,
    missingRevenue,
    missingPositions: missingPositions.size,
    missingPricePositions: missingPricePositions.size,
  };
  const out: SalesReportRow[] = [];
  for (const acc of groups.values()) {
    const profit = acc.costedRevenue > 0 ? round2(acc.costedRevenue - acc.cost) : null;
    // Месячная выгрузка считает количество в килограммах, как кассовый отчёт;
    // у штучной позиции без веса остаётся её собственная единица.
    const monthly = by === 'monthly';
    const qtyOut = monthly
      ? round3(acc.weightKg > 0 ? acc.weightKg : acc.qty)
      : by === 'items'
        ? round3(acc.qty)
        : null;
    out.push({
      key: acc.key,
      name: acc.name,
      note: acc.note,
      color: acc.color,
      icon: acc.icon,
      unit: monthly ? (acc.weightKg > 0 ? 'kg' : acc.unit) : by === 'items' ? acc.unit : null,
      qty: qtyOut,
      packages: acc.packages,
      weightKg: round3(acc.weightKg),
      orders: acc.orders.size,
      positions: acc.positions.size,
      avgPrice: qtyOut != null && qtyOut > 0 ? round2(acc.revenue / qtyOut) : null,
      revenue: acc.revenue,
      cost: acc.cost,
      profit,
      markupPct: profit != null && acc.cost > 0 ? round2((profit / acc.cost) * 100) : null,
      sharePct: revenue > 0 ? round2((acc.revenue / revenue) * 100) : 0,
      missingCost: acc.revenue > acc.costedRevenue,
    });
  }

  if (by === 'months') {
    out.sort((a, b) => a.key.localeCompare(b.key));
  } else {
    out.sort((a, b) => b.revenue - a.revenue || a.name.localeCompare(b.name, 'ru'));
  }

  let previous: SalesReport['previous'];
  if (options.compare) {
    // Прошлый календарный месяц/год для целых периодов, иначе — такой же отрезок перед текущим.
    const prevRange = previousPeriod(from, to);
    const prev = await salesReport({ ...prevRange, by: 'items', storeId, catalogId, issuedOnly: options.issuedOnly });
    previous = { ...prevRange, totals: prev.totals };
  }

  return {
    from,
    to,
    by,
    rows: out,
    totals,
    attention: [...attention.values()].sort((a, b) => b.revenue - a.revenue),
    ...(previous ? { previous } : {}),
  };
}

/** Производственные факты: ассортимент, потери в рецептурах, склад и число дней с отгрузками. */
export interface ProductionFacts {
  recipes: number;
  recipesWithSku: number;
  recipesWithoutSku: number;
  skus: number;
  skusNoPrice: number;
  skusNoCost: number;
  /** Активные фасовки без продаж за выбранный период и фильтры. */
  skusNoSales: number;
  nodes: number;
  lossNodes: number;
  /** Средние заявленные потери по строкам рецептур с потерями, %. */
  avgLossPct: number;
  maxLossPct: number;
  /** Текущая стоимость сырья на складе (не зависит от периода). */
  stockValue: number;
  lowStock: number;
  /** Сколько разных дат доставки было за период (дней с отгрузками). */
  deliveryDays: number;
}

/** Сводная статистика за период: итоги, динамика к прошлому периоду и разрезы одним ответом. */
export interface StatisticsReport {
  from: string;
  to: string;
  totals: SalesReportTotals;
  previous: { from: string; to: string; totals: SalesReportTotals };
  months: SalesReportRow[];
  stores: SalesReportRow[];
  catalogs: SalesReportRow[];
  items: SalesReportRow[];
  attention: SalesReportAttentionRow[];
  /** Производственные показатели: ассортимент, потери, склад. */
  production: ProductionFacts;
}

interface ProductionRow {
  recipes: number;
  recipesWithSku: number;
  skus: number;
  skusNoPrice: number;
  skusNoCost: number;
  skusNoSales: number;
  nodes: number;
  lossNodes: number;
  avgLossPct: number;
  maxLossPct: number;
  stockValue: number;
  lowStock: number;
  deliveryDays: number;
}

async function productionFacts(options: {
  from: string;
  to: string;
  storeId: number | null;
  catalogId: number | null;
  issuedOnly?: boolean;
}): Promise<ProductionFacts> {
  const { from, to, storeId, catalogId } = options;
  const { rows } = await pool.query<ProductionRow>(
    `select
       (select count(*)::int from products p
         where ($4::int is null or p.catalog_id = $4)) as recipes,
       (select count(distinct ps.product_id)::int
          from product_skus ps join products p on p.id = ps.product_id
         where not ps.archived and ($4::int is null or p.catalog_id = $4)) as "recipesWithSku",
       (select count(*)::int
          from product_skus ps join products p on p.id = ps.product_id
         where not ps.archived and ($4::int is null or p.catalog_id = $4)) as skus,
       (select count(*)::int
          from product_skus ps join products p on p.id = ps.product_id
         where not ps.archived and ps.price <= 0 and ($4::int is null or p.catalog_id = $4)) as "skusNoPrice",
       (select count(*)::int
          from product_skus ps join products p on p.id = ps.product_id
         where not ps.archived and ps.cost_price <= 0 and ($4::int is null or p.catalog_id = $4)) as "skusNoCost",
       (select count(*)::int
          from product_skus ps join products p on p.id = ps.product_id
         where not ps.archived and ($4::int is null or p.catalog_id = $4)
           and not exists (
             select 1
               from store_orders o join ${accountingLines()}
              where i.packaging_id = ps.id
                ${options.issuedOnly ? 'and i.issued' : ''}
                and ($4::int is null or i.catalog_id = $4)
                and o.delivery_date between $1::date and $2::date
                and ($3::int is null or o.store_id = $3))) as "skusNoSales",
       (select count(*)::int
          from product_nodes pn join products p on p.id = pn.product_id
         where ($4::int is null or p.catalog_id = $4)) as nodes,
       (select count(*)::int
          from product_nodes pn join products p on p.id = pn.product_id
         where pn.loss_pct > 0 and ($4::int is null or p.catalog_id = $4)) as "lossNodes",
       (select coalesce(avg(pn.loss_pct), 0)::float8
          from product_nodes pn join products p on p.id = pn.product_id
         where pn.loss_pct > 0 and ($4::int is null or p.catalog_id = $4)) as "avgLossPct",
       (select coalesce(max(pn.loss_pct), 0)::float8
          from product_nodes pn join products p on p.id = pn.product_id
         where ($4::int is null or p.catalog_id = $4)) as "maxLossPct",
       (select coalesce(sum(s.qty * s.avg_cost), 0)::float8
          from stock s join materials m on m.id = s.product_id and m.active) as "stockValue",
       (select count(*)::int
          from stock s join materials m on m.id = s.product_id and m.active and m.min_stock > 0
         where s.qty < m.min_stock) as "lowStock",
       (select count(distinct o.delivery_date)::int
          from store_orders o
         where o.delivery_date between $1::date and $2::date
           and ($3::int is null or o.store_id = $3)
           ${options.issuedOnly ? 'and exists(select 1 from order_documents d where d.delivery_date=o.delivery_date and d.store_id=o.store_id)' : ''}) as "deliveryDays"`,
    [from, to, storeId, catalogId]
  );
  const row = rows[0];
  return {
    recipes: Number(row.recipes),
    recipesWithSku: Number(row.recipesWithSku),
    recipesWithoutSku: Number(row.recipes) - Number(row.recipesWithSku),
    skus: Number(row.skus),
    skusNoPrice: Number(row.skusNoPrice),
    skusNoCost: Number(row.skusNoCost),
    skusNoSales: Number(row.skusNoSales),
    nodes: Number(row.nodes),
    lossNodes: Number(row.lossNodes),
    avgLossPct: round2(Number(row.avgLossPct)),
    maxLossPct: round2(Number(row.maxLossPct)),
    stockValue: round2(Number(row.stockValue)),
    lowStock: Number(row.lowStock),
    deliveryDays: Number(row.deliveryDays),
  };
}

export async function statisticsReport(options: {
  from: string;
  to: string;
  storeId: number | null;
  catalogId: number | null;
  issuedOnly?: boolean;
}): Promise<StatisticsReport> {
  const [months, stores, catalogs, items, production] = await Promise.all([
    salesReport({ ...options, by: 'months', compare: true }),
    salesReport({ ...options, by: 'stores' }),
    salesReport({ ...options, by: 'catalogs' }),
    salesReport({ ...options, by: 'items' }),
    productionFacts(options),
  ]);

  return {
    from: options.from,
    to: options.to,
    totals: items.totals,
    previous: months.previous ?? {
      from: options.from,
      to: options.to,
      totals: months.totals,
    },
    months: months.rows,
    stores: stores.rows,
    catalogs: catalogs.rows,
    items: items.rows,
    attention: items.attention,
    production,
  };
}
