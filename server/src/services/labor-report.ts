/**
 * Статистика труда: человеко-часы из рецептур × стоимость часа из средней зарплаты.
 * Показывает труд отдельно от сырья и «полную» экономику там, где известны и
 * себестоимость, и человеко-часы.
 */
import { LABOR_MONTHLY_HOURS, laborSettings } from './settings';
import { salesMeasures } from './sales-report';

export interface LaborMonth {
  key: string;
  label: string;
  laborHours: number;
  laborCost: number;
  laborPerKg: number | null;
  laborSharePct: number | null;
  revenue: number;
  fullRevenue: number;
  fullCost: number;
  marginAfterLaborPct: number | null;
}

export interface LaborProduct {
  name: string;
  catalog: string;
  laborHours: number;
  laborCost: number;
  weightKg: number;
  revenue: number;
  laborPerKg: number | null;
  laborSharePct: number | null;
  marginAfterLaborPct: number | null;
}

export interface LaborReport {
  salary: number;
  hourlyRate: number;
  monthlyHours: number;
  totals: {
    laborHours: number;
    laborCost: number;
    laborPerKg: number | null;
    laborSharePct: number | null;
    fullRevenue: number;
    fullCost: number;
    profitAfterLabor: number | null;
    marginAfterLaborPct: number | null;
    revenue: number;
    weightKg: number;
  };
  months: LaborMonth[];
  products: LaborProduct[];
  catalogs: LaborProduct[];
  coverage: {
    positions: number;
    withLabor: number;
    revenue: number;
    laborRevenue: number;
    fullRevenue: number;
    fullCost: number;
  };
}

interface Acc {
  revenue: number;
  weightKg: number;
  laborHours: number;
  laborCost: number;
  laborWeightKg: number;
  fullRevenue: number;
  fullMaterial: number;
  fullLabor: number;
  fullWeightKg: number;
}

const empty = (): Acc => ({
  revenue: 0,
  weightKg: 0,
  laborHours: 0,
  laborCost: 0,
  laborWeightKg: 0,
  fullRevenue: 0,
  fullMaterial: 0,
  fullLabor: 0,
  fullWeightKg: 0,
});

const r2 = (n: number): number => Math.round((n + Number.EPSILON) * 100) / 100;

function monthKeys(from: string, to: string): string[] {
  const out: string[] = [];
  let [y, m] = [Number(from.slice(0, 4)), Number(from.slice(5, 7))];
  const end = to.slice(0, 7);
  for (let guard = 0; guard < 240; guard += 1) {
    const key = `${y}-${String(m).padStart(2, '0')}`;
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

const MONTHS = [
  'янв', 'фев', 'мар', 'апр', 'май', 'июн',
  'июл', 'авг', 'сен', 'окт', 'ноя', 'дек',
];

function monthLabel(key: string): string {
  const [y, m] = key.split('-').map(Number);
  return `${MONTHS[(m ?? 1) - 1] ?? key} ${String(y).slice(2)}`;
}

function summarize(acc: Acc) {
  const fullCost = acc.fullMaterial + acc.fullLabor;
  const profit = acc.fullRevenue > 0 ? acc.fullRevenue - fullCost : null;
  return {
    laborHours: r2(acc.laborHours),
    laborCost: r2(acc.laborCost),
    laborPerKg: acc.laborWeightKg > 0 ? r2(acc.laborCost / acc.laborWeightKg) : null,
    laborSharePct: fullCost > 0 ? r2((acc.fullLabor / fullCost) * 100) : null,
    fullRevenue: r2(acc.fullRevenue),
    fullCost: r2(fullCost),
    profitAfterLabor: profit == null ? null : r2(profit),
    marginAfterLaborPct:
      profit != null && acc.fullRevenue > 0 ? r2((profit / acc.fullRevenue) * 100) : null,
    revenue: r2(acc.revenue),
    weightKg: r2(acc.weightKg),
  };
}

function bump(acc: Acc, m: Awaited<ReturnType<typeof salesMeasures>>[number], salaryKnown: boolean): void {
  acc.revenue += m.revenue;
  acc.weightKg += m.weightKg;
  acc.laborHours += m.laborHours;
  acc.laborCost += m.laborCost;
  if (m.laborKnown) acc.laborWeightKg += m.weightKg;
  // Полная экономика — только там, где известны и себестоимость, и труд.
  if (salaryKnown && m.costed && m.laborKnown) {
    acc.fullRevenue += m.revenue;
    acc.fullMaterial += m.cost;
    acc.fullLabor += m.laborCost;
    acc.fullWeightKg += m.weightKg;
  }
}

export async function laborReport(options: {
  from: string;
  to: string;
  storeId: number | null;
  catalogId: number | null;
}): Promise<LaborReport> {
  const [measures, salary] = await Promise.all([salesMeasures(options), laborSettings()]);
  const hourlyRate = salary.monthlySalary > 0 ? salary.monthlySalary / LABOR_MONTHLY_HOURS : 0;
  const salaryKnown = hourlyRate > 0;

  const keys = monthKeys(options.from, options.to);
  const months = new Map<string, Acc>(keys.map((key) => [key, empty()]));
  const products = new Map<string, { name: string; catalog: string; acc: Acc }>();
  const catalogs = new Map<string, { name: string; acc: Acc }>();
  const total = empty();
  const packages = new Set<number>();
  const laborPackages = new Set<number>();
  let laborRevenue = 0;

  for (const m of measures) {
    packages.add(m.packagingId);
    if (m.laborKnown) {
      laborPackages.add(m.packagingId);
      laborRevenue += m.revenue;
    }
    const monthKey = m.date.slice(0, 7);
    const month = months.get(monthKey);
    if (month) bump(month, m, salaryKnown);
    bump(total, m, salaryKnown);

    const product = products.get(`p${m.productId}`) ?? { name: m.name, catalog: m.catalogName, acc: empty() };
    bump(product.acc, m, salaryKnown);
    products.set(`p${m.productId}`, product);

    const catalog = catalogs.get(m.catalogName) ?? { name: m.catalogName, acc: empty() };
    bump(catalog.acc, m, salaryKnown);
    catalogs.set(m.catalogName, catalog);
  }

  const list = (items: { name: string; catalog?: string; acc: Acc }[]): LaborProduct[] =>
    items
      .map((x) => {
        const s = summarize(x.acc);
        return {
          name: x.name,
          catalog: x.catalog ?? '',
          laborHours: s.laborHours,
          laborCost: s.laborCost,
          weightKg: s.weightKg,
          revenue: s.revenue,
          laborPerKg: s.laborPerKg,
          laborSharePct: s.laborSharePct,
          marginAfterLaborPct: s.marginAfterLaborPct,
        };
      })
      .filter((x) => x.laborHours > 0)
      .sort((a, b) => b.laborCost - a.laborCost || b.laborHours - a.laborHours);

  const totalSummary = summarize(total);
  return {
    salary: salary.monthlySalary,
    hourlyRate: r2(hourlyRate),
    monthlyHours: r2(LABOR_MONTHLY_HOURS),
    totals: totalSummary,
    months: keys.map((key) => {
      const s = summarize(months.get(key) ?? empty());
      return {
        key,
        label: monthLabel(key),
        laborHours: s.laborHours,
        laborCost: s.laborCost,
        laborPerKg: s.laborPerKg,
        laborSharePct: s.laborSharePct,
        revenue: s.revenue,
        fullRevenue: s.fullRevenue,
        fullCost: s.fullCost,
        marginAfterLaborPct: s.marginAfterLaborPct,
      };
    }),
    products: list([...products.values()]).slice(0, 20),
    catalogs: list([...catalogs.values()]),
    coverage: {
      positions: packages.size,
      withLabor: laborPackages.size,
      revenue: totalSummary.revenue,
      laborRevenue: r2(laborRevenue),
      fullRevenue: totalSummary.fullRevenue,
      fullCost: totalSummary.fullCost,
    },
  };
}
