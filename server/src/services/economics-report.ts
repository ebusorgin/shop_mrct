/**
 * Экономика производства за период: выручка − сырьё − труд − накладные расходы.
 *
 * Накладные (аренда, электричество, налоги, прочие зарплаты, прочее) заданы
 * месячными суммами и разносятся на период пропорционально календарным дням.
 * «В распоряжении» — свободный остаток после всех этих расходов.
 */
import { statisticsReport, type SalesReportRow } from './sales-report';
import { laborReport, type LaborReport } from './labor-report';
import {
  overheadMonthlyTotal,
  overheadSettings,
  type OverheadSettings,
} from './settings';

const DAY_MS = 86_400_000;

export interface EconomicsCategory {
  key: 'rent' | 'electricity' | 'taxes' | 'salaryOther' | 'other';
  label: string;
  /** Месячная сумма из настроек. */
  monthly: number;
  /** Сумма, отнесённая на выбранный период. */
  total: number;
}

export interface EconomicsMonth {
  /** YYYY-MM. */
  key: string;
  days: number;
  revenue: number;
  materials: number;
  labor: number;
  laborHours: number;
  overhead: number;
  /** Выручка − сырьё − труд (до накладных). */
  contribution: number;
  fullCost: number;
  /** Деньги в распоряжении: выручка − полная себестоимость. */
  available: number;
  marginPct: number | null;
  weightKg: number;
}

export interface EconomicsReport {
  from: string;
  to: string;
  salary: number;
  hourlyRate: number;
  overheads: {
    monthlyTotal: number;
    categories: EconomicsCategory[];
  };
  totals: {
    revenue: number;
    materials: number;
    labor: number;
    laborHours: number;
    overhead: number;
    contribution: number;
    fullCost: number;
    available: number;
    marginPct: number | null;
    weightKg: number;
    orders: number;
    /** Показатели на килограмм отгруженной продукции. */
    perKg: { fullCost: number; overhead: number; available: number; labor: number } | null;
  };
  months: EconomicsMonth[];
  coverage: {
    /** Выручка позиций без себестоимости — она не вошла в материалы. */
    missingRevenue: number;
    laborPositions: number;
    laborWithHours: number;
  };
}

const round2 = (n: number): number => Math.round((n + Number.EPSILON) * 100) / 100;
const round3 = (n: number): number => Math.round((n + Number.EPSILON) * 1000) / 1000;

function monthLength(key: string): number {
  const [y, m] = key.split('-').map(Number);
  return new Date(Date.UTC(y, m, 0)).getUTCDate();
}

/** Сколько дней месяца key попадает в [from, to]. */
function daysInPeriod(key: string, from: string, to: string): number {
  const [y, m] = key.split('-').map(Number);
  const start = Date.UTC(y, m - 1, 1);
  const end = Date.UTC(y, m, 0);
  const fromMs = Date.parse(`${from}T00:00:00Z`);
  const toMs = Date.parse(`${to}T00:00:00Z`);
  const s = Math.max(start, fromMs);
  const e = Math.min(end, toMs);
  return e >= s ? Math.round((e - s) / DAY_MS) + 1 : 0;
}

export interface EconomicsInput {
  from: string;
  to: string;
  overheads: OverheadSettings;
  salary: number;
  hourlyRate: number;
  statsMonths: Pick<SalesReportRow, 'key' | 'revenue' | 'cost' | 'weightKg' | 'orders'>[];
  laborMonths: Pick<LaborReport['months'][number], 'key' | 'laborHours' | 'laborCost'>[];
  missingRevenue: number;
  laborPositions: number;
  laborWithHours: number;
}

/** Чистый расчёт — без БД, чтобы проверять разнесение расходов тестами. */
export function buildEconomics(input: EconomicsInput): EconomicsReport {
  const laborByKey = new Map(input.laborMonths.map((m) => [m.key, m]));
  const monthlyTotal = overheadMonthlyTotal(input.overheads);

  let totalRatio = 0;
  const months: EconomicsMonth[] = [];
  for (const row of input.statsMonths) {
    const key = row.key.startsWith('m') ? row.key.slice(1) : row.key;
    const days = daysInPeriod(key, input.from, input.to);
    if (!days) continue;
    const ratio = days / monthLength(key);
    totalRatio += ratio;

    const revenue = round2(row.revenue);
    const materials = round2(row.cost);
    const labor = round2(laborByKey.get(key)?.laborCost ?? 0);
    const laborHours = round2(laborByKey.get(key)?.laborHours ?? 0);
    const overhead = round2(monthlyTotal * ratio);
    const contribution = round2(revenue - materials - labor);
    const fullCost = round2(materials + labor + overhead);
    const available = round2(revenue - fullCost);

    months.push({
      key,
      days,
      revenue,
      materials,
      labor,
      laborHours,
      overhead,
      contribution,
      fullCost,
      available,
      marginPct: revenue > 0 ? round2((available / revenue) * 100) : null,
      weightKg: round3(row.weightKg),
    });
  }

  const sum = (pick: (m: EconomicsMonth) => number): number =>
    round2(months.reduce((acc, m) => acc + pick(m), 0));

  const totals = {
    revenue: sum((m) => m.revenue),
    materials: sum((m) => m.materials),
    labor: sum((m) => m.labor),
    laborHours: sum((m) => m.laborHours),
    overhead: sum((m) => m.overhead),
    contribution: sum((m) => m.contribution),
    fullCost: sum((m) => m.fullCost),
    available: sum((m) => m.available),
    marginPct: null as number | null,
    weightKg: round3(months.reduce((acc, m) => acc + m.weightKg, 0)),
    orders: input.statsMonths.reduce((acc, m) => acc + Number(m.orders || 0), 0),
    perKg: null as EconomicsReport['totals']['perKg'],
  };
  totals.marginPct = totals.revenue > 0 ? round2((totals.available / totals.revenue) * 100) : null;
  if (totals.weightKg > 0) {
    totals.perKg = {
      fullCost: round2(totals.fullCost / totals.weightKg),
      overhead: round2(totals.overhead / totals.weightKg),
      available: round2(totals.available / totals.weightKg),
      labor: round2(totals.labor / totals.weightKg),
    };
  }

  const categories: EconomicsCategory[] = [
    { key: 'rent', label: 'Аренда', monthly: input.overheads.rentMonthly, total: round2(input.overheads.rentMonthly * totalRatio) },
    { key: 'electricity', label: 'Электричество', monthly: input.overheads.electricityMonthly, total: round2(input.overheads.electricityMonthly * totalRatio) },
    { key: 'taxes', label: 'Налоги', monthly: input.overheads.taxesMonthly, total: round2(input.overheads.taxesMonthly * totalRatio) },
    { key: 'salaryOther', label: 'Зарплата (прочие)', monthly: input.overheads.salaryOtherMonthly, total: round2(input.overheads.salaryOtherMonthly * totalRatio) },
    { key: 'other', label: 'Прочее', monthly: input.overheads.otherMonthly, total: round2(input.overheads.otherMonthly * totalRatio) },
  ];

  return {
    from: input.from,
    to: input.to,
    salary: input.salary,
    hourlyRate: input.hourlyRate,
    overheads: { monthlyTotal, categories },
    totals,
    months,
    coverage: {
      missingRevenue: round2(input.missingRevenue),
      laborPositions: input.laborPositions,
      laborWithHours: input.laborWithHours,
    },
  };
}

export async function economicsReport(options: { from: string; to: string }): Promise<EconomicsReport> {
  const [stats, labor, overheads] = await Promise.all([
    statisticsReport({ ...options, storeId: null, catalogId: null }),
    laborReport({ ...options, storeId: null, catalogId: null }),
    overheadSettings(),
  ]);
  return buildEconomics({
    from: options.from,
    to: options.to,
    overheads,
    salary: labor.salary,
    hourlyRate: labor.hourlyRate,
    statsMonths: stats.months,
    laborMonths: labor.months,
    missingRevenue: stats.totals.missingRevenue,
    laborPositions: labor.coverage.positions,
    laborWithHours: labor.coverage.withLabor,
  });
}
