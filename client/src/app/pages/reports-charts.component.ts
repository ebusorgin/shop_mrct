import { ChangeDetectionStrategy, Component, DestroyRef, computed, effect, inject, input, signal } from '@angular/core';
import { RouterLink } from '@angular/router';
import { takeUntilDestroyed } from '@angular/core/rxjs-interop';
import { finalize } from 'rxjs';
import { ApiService } from '../core/api.service';
import { currencySymbol } from '../core/currency';
import { httpErr } from '../core/format';
import { ChartPoint, ChartsReport } from '../core/models';
import { HintDirective } from '../shared/hint.directive';
import {
  ChartFrame,
  Series,
  buildChart,
  buildDonut,
  buildScatter,
  fmtValue,
  grouped,
} from '../shared/svg-chart';
import { SvgChartComponent } from './svg-chart.component';
import { ChartCardComponent } from './chart-card.component';
import { DonutChartComponent } from './donut-chart.component';
import { RankListComponent, RankRow } from './rank-list.component';

/** Фирменные цвета графиков — атрибутами, чтобы PNG-выгрузка не зависела от CSS страницы. */
const C = {
  rev: '#1f91d9',
  cost: '#e8a33d',
  prof: '#1a8a4a',
  prev: '#98a2b3',
  year: '#7c5cff',
  red: '#e11b22',
  dark: '#006699',
  teal: '#0aa8a0',
};

/** Палитра для структурных разрезов (категории, поставщики) — порядок устойчив между перерисовками. */
const PAL = [
  '#1f91d9', '#1a8a4a', '#e8a33d', '#7c5cff', '#0aa8a0',
  '#e11b22', '#f472b6', '#0ea5e9', '#a3e635', '#64748b',
];

const GRAN_LABEL: Record<string, string> = { day: 'по дням', week: 'по неделям', month: 'по месяцам' };

interface Kpi {
  label: string;
  value: string;
  sub?: string;
  delta?: string;
  tone?: 'up' | 'down' | 'flat';
  hint: string;
}

function pad(n: number): string {
  return String(n).padStart(2, '0');
}

/** 12.05.2026 — как в остальных разделах отчётов. */
function dmy(value: string): string {
  const [y, m, d] = value.split('-');
  return `${d}.${m}.${y}`;
}

function money(value: number | null): string {
  return value == null ? '—' : `${grouped(value, 2)}\u00A0${currencySymbol()}`;
}

function pct(value: number | null): string {
  return value == null ? '—' : `${grouped(value, 2)}\u00A0%`;
}

/** Ряд выровнен по индексу осевой; недостающих точек нет — null, а не ноль. */
function aligned(list: ChartPoint[] | undefined, len: number, pick: (p: ChartPoint) => number | null): (number | null)[] {
  return Array.from({ length: len }, (_, i) => (list && list[i] ? pick(list[i]) : null));
}

/** Прирост к прошлому периоду: «+12,4 %» или «—», если базы нет. */
function delta(cur: number, base: number): { text: string; tone: 'up' | 'down' | 'flat' } | undefined {
  if (!Number.isFinite(base) || base === 0) return undefined;
  const d = ((cur - base) / Math.abs(base)) * 100;
  const sign = d > 0 ? '+' : d < 0 ? '-' : '';
  return { text: `${sign}${grouped(Math.abs(d), 1)}\u00A0% к пред. периоду`, tone: d > 0 ? 'up' : d < 0 ? 'down' : 'flat' };
}

@Component({
  selector: 'app-reports-charts',
  standalone: true,
  imports: [
    HintDirective,
    RouterLink,
    SvgChartComponent,
    ChartCardComponent,
    DonutChartComponent,
    RankListComponent,
  ],
  templateUrl: './reports-charts.component.html',
  styleUrl: './reports-charts.component.css',
  changeDetection: ChangeDetectionStrategy.OnPush,
})
export class ReportsChartsComponent {
  private api = inject(ApiService);
  private destroyRef = inject(DestroyRef);

  readonly from = input.required<string>();
  readonly to = input.required<string>();
  readonly storeId = input<number | null>(null);
  readonly catalogId = input<number | null>(null);

  readonly data = signal<ChartsReport | null>(null);
  readonly loading = signal(false);
  readonly exporting = signal(false);
  readonly err = signal('');
  /** Открытый блок «чего нельзя построить» — по умолчанию свёрнут. */
  readonly showUnavailable = signal(false);

  /** Форматтеры для шаблона — те же, что в таблицах отчётов. */
  readonly money = money;
  readonly pct = pct;
  readonly grouped = grouped;
  readonly dmy = dmy;
  readonly rulesHint =
    'Продажи — сохранённые заказы магазинов по датам доставки; деньги без PDV. Длительность периода сама выбирает шаг оси: до 45 дней — дни, до 140 — недели, дальше месяцы. Где данных нет, график остаётся пустым: значения не подменяем нулём и не экстраполируем.';

  private key = '';

  constructor() {
    effect(() => {
      const from = this.from();
      const to = this.to();
      if (!from || !to) return;
      const key = `${from}|${to}|${this.storeId() ?? ''}|${this.catalogId() ?? ''}`;
      if (key === this.key) return;
      this.key = key;
      // Загрузку поднимаем микрозадачей: эффект идёт внутри проверки изменения,
      // а сигнал loading/data меняется уже в следующем цикле — без ExpressionChangedAfterChecked.
      queueMicrotask(() => {
        if (this.key === key) this.load(key);
      });
    });
  }

  private load(key: string): void {
    this.loading.set(true);
    this.err.set('');
    this.api
      .chartsReport$({ from: this.from(), to: this.to(), storeId: this.storeId(), catalogId: this.catalogId() })
      .pipe(
        takeUntilDestroyed(this.destroyRef),
        finalize(() => {
          if (this.key === key) this.loading.set(false);
        })
      )
      .subscribe({
        next: (report) => {
          if (this.key === key) this.data.set(report);
        },
        error: (e) => {
          if (this.key === key) this.err.set(`Не удалось загрузить графики: ${httpErr(e)}`);
        },
      });
  }

  /** Выгрузка всех чисел вкладок в Excel — лист на группу графиков + методика. */
  downloadExcel(): void {
    const from = this.from();
    const to = this.to();
    if (!from || !to || this.exporting()) return;
    this.exporting.set(true);
    this.err.set('');
    this.api
      .chartsExport$({ from, to, storeId: this.storeId(), catalogId: this.catalogId() })
      .pipe(
        takeUntilDestroyed(this.destroyRef),
        finalize(() => this.exporting.set(false))
      )
      .subscribe({
        next: (resp) => {
          const blob = resp.body;
          if (!blob) {
            this.err.set('Сервер вернул пустой файл');
            return;
          }
          const header = resp.headers.get('Content-Disposition') ?? '';
          const match = header.match(/filename="?([^";]+)"?/);
          const url = URL.createObjectURL(blob);
          const a = document.createElement('a');
          a.href = url;
          a.download = match ? match[1] : `grafiki-${from}_${to}.xlsx`;
          a.click();
          setTimeout(() => URL.revokeObjectURL(url), 2000);
        },
        error: (e) => this.err.set(`Не удалось сформировать выгрузку${(e as { status?: number })?.status ? ` (${(e as { status?: number }).status})` : ''}`),
      });
  }


  // ---------- общие подписи и плитка ----------

  readonly gran = computed(() => GRAN_LABEL[this.data()?.granularity ?? ''] ?? '');
  readonly points = computed<ChartPoint[]>(() => this.data()?.points ?? []);
  readonly labels = computed(() => this.points().map((p) => p.label));
  readonly totals = computed<ChartPoint | null>(() => this.data()?.totals ?? null);
  readonly period = computed(() => `${dmy(this.from())} — ${dmy(this.to())}`);
  readonly prevPeriod = computed(() => {
    const d = this.data();
    return d ? `${dmy(d.previous.from)} — ${dmy(d.previous.to)}` : '';
  });
  readonly yearPeriod = computed(() => {
    const d = this.data();
    return d ? `${dmy(d.lastYear.from)} — ${dmy(d.lastYear.to)}` : '';
  });

  readonly kpis = computed<Kpi[]>(() => {
    const d = this.data();
    if (!d) return [];
    const t = d.totals;
    const p = d.previousTotals;
    const y = d.lastYearTotals;
    const pp = (cur: number | null, base: number | null): Kpi['delta'] | undefined => {
      if (cur == null || base == null) return undefined;
      const diff = cur - base;
      return `${diff > 0 ? '+' : diff < 0 ? '-' : ''}${grouped(Math.abs(diff), 1)} п.п. к пред. периоду`;
    };
    const toneOf = (cur: number | null, base: number | null): 'up' | 'down' | 'flat' | undefined => {
      if (cur == null || base == null || cur === base) return undefined;
      return cur > base ? 'up' : 'down';
    };
    const rev = delta(t.revenue, p.revenue);
    const revYear = y.revenue > 0 ? `${grouped(((t.revenue - y.revenue) / Math.abs(y.revenue)) * 100, 1)} % к году` : '';
    const cost = delta(t.cost, p.cost);
    const profit = delta(t.profit ?? 0, p.profit ?? 0);
    return [
      {
        label: 'Выручка',
        value: money(t.revenue),
        sub: revYear,
        delta: rev?.text,
        tone: rev?.tone,
        hint: 'Сумма сохранённых заказов магазинов по датам доставки: количество упаковок × цена фасовки. Цены текущие.',
      },
      {
        label: 'Себестоимость',
        value: money(t.cost),
        delta: cost?.text,
        tone: cost?.tone,
        hint: 'Себестоимость фасовки × количество проданных упаковок. Позиции без себестоимости в сумму не входят.',
      },
      {
        label: 'Валовая прибыль',
        value: money(t.profit),
        delta: profit?.text,
        tone: toneOf(t.profit, p.profit),
        hint: 'Выручка минус себестоимость по позициям, у которых задана себестоимость.',
      },
      {
        label: 'Маржа',
        value: pct(t.marginPct),
        delta: pp(t.marginPct, p.marginPct),
        hint: 'Валовая прибыль ÷ выручка позиций с себестоимостью × 100. Цены и себестоимость без PDV.',
      },
      {
        label: 'Наценка',
        value: pct(t.markupPct),
        delta: pp(t.markupPct, p.markupPct),
        hint: 'Валовая прибыль ÷ себестоимость × 100.',
      },
      {
        label: 'Food cost',
        value: pct(t.foodCostPct),
        delta: pp(t.foodCostPct, p.foodCostPct),
        hint: 'Себестоимость ÷ выручка позиций с себестоимостью × 100.',
      },
      {
        label: 'Отгружено',
        value: `${grouped(t.weightKg, 1)}\u00A0кг`,
        sub: `${grouped(t.packages, 0)} упаковок`,
        hint: 'Вес отгруженной продукции в кг (объём 1 л = 1 кг); штучные позиции без веса в кг не входят.',
      },
      {
        label: 'Средний чек',
        value: money(t.avgCheck),
        sub: `${grouped(t.orders, 0)} заказов · ${grouped(t.positions, 0)} позиций`,
        hint: 'Выручка ÷ число заказов за период.',
      },
    ];
  });

  /** Доля выручки и прибыли, приходящаяся на позиции без себестоимости. */
  readonly uncostedShare = computed(() => {
    const t = this.totals();
    if (!t || t.revenue <= 0) return null;
    const rest = t.revenue - t.costedRevenue;
    if (rest <= 0) return null;
    return (rest / t.revenue) * 100;
  });

  // ---------- финансовые ряды ----------

  readonly moneyChart = computed<ChartFrame | null>(() => {
    const d = this.data();
    if (!d) return null;
    const labels = this.labels();
    const pts = this.points();
    return buildChart(labels, [
      { name: 'Выручка', color: C.rev, kind: 'bar', fmt: 'money', values: pts.map((p) => p.revenue) },
      { name: 'Себестоимость', color: C.cost, kind: 'bar', fmt: 'money', values: pts.map((p) => p.cost) },
      { name: 'Валовая прибыль', color: C.prof, kind: 'bar', fmt: 'money', values: pts.map((p) => p.profit) },
      {
        name: 'Выручка предыдущего периода',
        color: C.prev,
        kind: 'line',
        dash: '6 4',
        fmt: 'money',
        values: aligned(d.previous.points, labels.length, (p) => p.revenue),
      },
      {
        name: 'Выручка год назад',
        color: C.year,
        kind: 'line',
        dash: '2 4',
        fmt: 'money',
        values: aligned(d.lastYear.points, labels.length, (p) => p.revenue),
      },
    ]);
  });

  readonly marginChart = computed<ChartFrame | null>(() => {
    const pts = this.points();
    if (!this.data()) return null;
    return buildChart(this.labels(), [
      { name: 'Маржа, %', color: C.dark, kind: 'line', fmt: 'pct', values: pts.map((p) => p.marginPct) },
      { name: 'Наценка, %', color: C.prof, kind: 'line', fmt: 'pct', values: pts.map((p) => p.markupPct) },
      { name: 'Food cost, %', color: C.cost, kind: 'line', fmt: 'pct', values: pts.map((p) => p.foodCostPct) },
    ]);
  });

  readonly volumeChart = computed<ChartFrame | null>(() => {
    const pts = this.points();
    if (!this.data()) return null;
    return buildChart(this.labels(), [
      { name: 'Отгружено, кг', color: C.rev, kind: 'bar', fmt: 'kg', values: pts.map((p) => p.weightKg) },
      { name: 'Упаковок', color: C.teal, kind: 'bar', fmt: 'num', values: pts.map((p) => p.packages) },
      { name: 'Заказов', color: C.dark, kind: 'line', axis: 'right', fmt: 'num', values: pts.map((p) => p.orders) },
    ]);
  });

  readonly unitChart = computed<ChartFrame | null>(() => {
    const pts = this.points();
    if (!this.data()) return null;
    return buildChart(this.labels(), [
      { name: 'Цена за кг', color: C.rev, kind: 'line', fmt: 'money', values: pts.map((p) => p.revenuePerKg) },
      { name: 'Себестоимость за кг', color: C.cost, kind: 'line', fmt: 'money', values: pts.map((p) => p.costPerKg) },
      { name: 'Прибыль за кг', color: C.prof, kind: 'line', fmt: 'money', values: pts.map((p) => p.profitPerKg) },
    ]);
  });

  readonly checkChart = computed<ChartFrame | null>(() => {
    const pts = this.points();
    if (!this.data()) return null;
    return buildChart(this.labels(), [
      { name: 'Средний чек', color: C.dark, kind: 'line', fmt: 'money', values: pts.map((p) => p.avgCheck) },
      {
        name: 'Позиций в заказе',
        color: C.teal,
        kind: 'line',
        axis: 'right',
        dash: '6 4',
        fmt: 'num',
        values: pts.map((p) => (p.orders > 0 ? Math.round((p.positions / p.orders) * 10) / 10 : null)),
      },
    ]);
  });

  /** Выручка прошлых периодов относительно текущего индекса — для таблицы «сравнение». */
  readonly compareRows = computed(() => {
    const d = this.data();
    if (!d) return [];
    return this.points().map((p, i) => ({
      label: p.label,
      revenue: p.revenue,
      prev: d.previous.points[i]?.revenue ?? null,
      year: d.lastYear.points[i]?.revenue ?? null,
      profit: p.profit,
      margin: p.marginPct,
    }));
  });

  // ---------- продажи: структура, микс, магазины ----------

  readonly catalogDonut = computed(() => {
    const d = this.data();
    if (!d) return null;
    return buildDonut(
      d.catalogs.map((c, i) => ({ label: c.name, value: c.revenue, color: c.color || PAL[i % PAL.length] })),
      200,
      36
    );
  });

  readonly mixChart = computed<ChartFrame | null>(() => {
    const d = this.data();
    if (!d) return null;
    const labels = this.labels();
    const top = d.catalogs.slice(0, 7);
    const rest = d.catalogs.slice(7);
    const totals = labels.map((_, i) =>
      d.catalogs.reduce((sum, c) => sum + (c.values[i] ?? 0), 0)
    );
    const series: Series[] = top.map((c, i) => ({
      name: c.name,
      color: c.color || PAL[i % PAL.length],
      kind: 'bar',
      stacked: true,
      fmt: 'pct',
      values: labels.map((_, j) => (totals[j] > 0 ? ((c.values[j] ?? 0) / totals[j]) * 100 : null)),
    }));
    if (rest.length) {
      series.push({
        name: 'Прочие каталоги',
        color: '#64748b',
        kind: 'bar',
        stacked: true,
        fmt: 'pct',
        values: labels.map((_, j) =>
          totals[j] > 0 ? (rest.reduce((sum, c) => sum + (c.values[j] ?? 0), 0) / totals[j]) * 100 : null
        ),
      });
    }
    return buildChart(labels, series, { h: 240 });
  });

  readonly catalogRows = computed<RankRow[]>(() => {
    const d = this.data();
    if (!d) return [];
    return this.rankRows(
      d.catalogs.map((c) => ({
        name: `${c.icon ?? ''} ${c.name}`.trim(),
        value: c.revenue,
        color: c.color || undefined,
        sub: `прибыль ${money(c.profit)} · маржа ${pct(c.profit == null || c.revenue <= 0 ? null : (c.profit / c.revenue) * 100)}`,
      })),
      'money'
    );
  });

  readonly storeRows = computed<RankRow[]>(() => {
    const d = this.data();
    if (!d) return [];
    return this.rankRows(
      d.stores.map((s) => ({
        name: s.name,
        value: s.revenue,
        sub: `${grouped(s.orders, 0)} зак. · ${grouped(s.weightKg, 1)} кг · наценка ${pct(s.markupPct)}`,
      })),
      'money',
      [C.dark, C.teal, C.prof, C.cost, C.rev]
    );
  });
  // ---------- позиции: ABC / XYZ / матрица / портфель ----------

  readonly paretoChart = computed<ChartFrame | null>(() => {
    const d = this.data();
    if (!d || !d.abc.cumulative.length) return null;
    const cum = d.abc.cumulative.slice(0, 40);
    return buildChart(
      cum.map((_, i) => String(i + 1)),
      [
        { name: 'Выручка позиции', color: C.rev, kind: 'bar', fmt: 'money', values: cum.map((c) => c.value) },
        {
          name: 'Накопительная доля выручки',
          color: C.dark,
          kind: 'line',
          axis: 'right',
          max: 100,
          fmt: 'pct',
          values: cum.map((c) => c.cumPct),
        },
      ],
      { h: 250, wideBars: true, dotRadius: 2.2, tipLabels: cum.map((c) => c.name) }
    );
  });

  readonly abcRows = computed<RankRow[]>(() => {
    const d = this.data();
    if (!d) return [];
    const cls = d.abc.classes;
    return (['A', 'B', 'C'] as const).map((key) => ({
      name: `${key} — ${key === 'A' ? 'до 80 % выручки' : key === 'B' ? '80–95 %' : 'остальные 5 %'}`,
      value: money(cls[key].revenue),
      pct: cls[key].sharePct,
      color: key === 'A' ? C.prof : key === 'B' ? C.cost : C.prev,
      sub: `${grouped(cls[key].count, 0)} позиц. · прибыль ${money(cls[key].profit)}`,
    }));
  });

  readonly xyzRows = computed<RankRow[]>(() => {
    const d = this.data();
    if (!d) return [];
    const cls = d.xyz.classes;
    return (['X', 'Y', 'Z'] as const).map((key) => ({
      name: `${key} — ${key === 'X' ? 'стабильный спрос (CV ≤ 25 %)' : key === 'Y' ? 'умеренные колебания' : 'неровный спрос'}`,
      value: money(cls[key].revenue),
      pct: cls[key].sharePct,
      color: key === 'X' ? C.dark : key === 'Y' ? C.cost : C.red,
      sub: `${grouped(cls[key].count, 0)} позиц. · прибыль ${money(cls[key].profit)}`,
    }));
  });

  readonly xyzNote = computed(() => {
    const d = this.data();
    if (!d) return '';
    if (!d.items.length) return 'За период нет продаж — классифицировать нечего.';
    if (d.xyz.classified === 0) {
      return `Ни у одной позиции нет минимум двух периодов с продажами (шаг оси — ${this.gran()}), поэтому CV и класс XYZ не считаются.`;
    }
    if (d.xyz.classified < d.items.length) {
      return `XYZ посчитан для ${grouped(d.xyz.classified, 0)} из ${grouped(d.items.length, 0)} позиций: у остальных продажи были не более чем в одном периоде.`;
    }
    return '';
  });

  /** Матрица 3×3: строки — ABC, столбцы — XYZ; в клетках число позиций и их выручка. */
  readonly matrixGrid = computed(() => {
    const d = this.data();
    if (!d) return [];
    return (['A', 'B', 'C'] as const).map((abc) => ({
      abc,
      cells: (['X', 'Y', 'Z'] as const).map((xyz) => {
        const cell = d.matrix.find((m) => m.abc === abc && m.xyz === xyz);
        return { xyz, count: cell?.count ?? 0, revenue: cell?.revenue ?? 0 };
      }),
    }));
  });

  readonly portfolioChart = computed(() => {
    const d = this.data();
    if (!d) return null;
    const pts = d.items
      .filter((i) => i.markupPct != null && i.revenue > 0)
      .map((i) => ({
        x: i.revenue,
        y: i.markupPct as number,
        size: i.weightKg,
        label: i.name,
        color: i.color || C.rev,
        tip: `${i.name} · выручка ${money(i.revenue)} · наценка ${pct(i.markupPct)} · ${grouped(i.weightKg, 1)} кг`,
      }));
    return { frame: buildScatter(pts, { h: 300 }), count: pts.length, skipped: d.items.length - pts.length };
  });

  readonly topProfitRows = computed<RankRow[]>(() => {
    const d = this.data();
    if (!d) return [];
    const list = d.items
      .filter((i) => i.profit != null)
      .slice()
      .sort((a, b) => (b.profit as number) - (a.profit as number))
      .slice(0, 10);
    return this.rankRows(
      list.map((i) => ({
        name: i.name,
        value: i.profit as number,
        color: i.color || undefined,
        sub: `${grouped(i.weightKg, 1)} кг · наценка ${pct(i.markupPct)} · доля ${pct(i.sharePct)}`,
      })),
      'money'
    );
  });

  readonly worstMarginRows = computed<RankRow[]>(() => {
    const d = this.data();
    if (!d) return [];
    const list = d.items
      .filter((i) => i.markupPct != null && i.revenue > 0)
      .slice()
      .sort((a, b) => (a.markupPct as number) - (b.markupPct as number))
      .slice(0, 8);
    return this.rankRows(
      list.map((i) => ({
        name: i.name,
        value: i.markupPct as number,
        color: (i.markupPct as number) < 0 ? C.red : (i.markupPct as number) < 30 ? C.cost : C.prof,
        tone: (i.markupPct as number) < 0 ? ('bad' as const) : (i.markupPct as number) < 30 ? ('warn' as const) : undefined,
        sub: `выручка ${money(i.revenue)} · прибыль ${money(i.profit)}`,
      })),
      'pct'
    );
  });

  /** Тренд «растёт/падает»: позиции с наибольшим отклонением последней трети периода. */
  readonly trendRows = computed<RankRow[]>(() => {
    const d = this.data();
    if (!d) return [];
    const list = d.items
      .filter((i) => i.trendPct != null && i.revenue > 0)
      .slice()
      .sort((a, b) => Math.abs(b.trendPct as number) - Math.abs(a.trendPct as number))
      .slice(0, 8);
    return this.rankRows(
      list.map((i) => ({
        name: i.name,
        value: Math.abs(i.trendPct as number),
        color: (i.trendPct as number) >= 0 ? C.prof : C.red,
        tone: (i.trendPct as number) >= 0 ? ('ok' as const) : ('bad' as const),
        sub: `${(i.trendPct as number) >= 0 ? 'рост' : 'спад'} ${grouped(Math.abs(i.trendPct as number), 1)} % · выручка ${money(i.revenue)}`,
      })),
      'pct'
    );
  });

  // ---------- состав себестоимости ----------

  readonly costStackChart = computed<ChartFrame | null>(() => {
    const d = this.data();
    if (!d || !d.costBreakdown.length) return null;
    const rows = d.costBreakdown.slice(0, 12);
    return buildChart(
      rows.map((_, i) => String(i + 1)),
      [
        { name: 'Сырьё по составу', color: C.rev, kind: 'bar', stacked: true, fmt: 'money', values: rows.map((r) => r.raw) },
        { name: 'Полуфабрикаты', color: C.teal, kind: 'bar', stacked: true, fmt: 'money', values: rows.map((r) => r.semi) },
        { name: 'Тара', color: C.cost, kind: 'bar', stacked: true, fmt: 'money', values: rows.map((r) => r.tare) },
        { name: 'Учтённая себестоимость', color: C.dark, kind: 'line', dash: '6 4', fmt: 'money', values: rows.map((r) => r.bookCost) },
      ],
      { h: 260, tipLabels: rows.map((r) => r.name), wideBars: true }
    );
  });

  readonly costDiffRows = computed<RankRow[]>(() => {
    const d = this.data();
    if (!d) return [];
    const list = d.costBreakdown
      .filter((r) => r.diffPct != null && Math.abs(r.diff) >= 1)
      .slice()
      .sort((a, b) => Math.abs(b.diffPct ?? 0) - Math.abs(a.diffPct ?? 0))
      .slice(0, 10);
    return this.rankRows(
      list.map((r) => ({
        name: r.name,
        value: Math.abs(r.diffPct as number),
        color: r.diff > 0 ? C.red : C.prof,
        tone: r.diff > 100 ? ('bad' as const) : ('warn' as const),
        sub: `состав ${money(r.recipeCost)} против учтённой ${money(r.bookCost)} · разница ${money(r.diff)}`,
      })),
      'pct'
    );
  });

  readonly coverageNote = computed(() => {
    const d = this.data();
    if (!d) return '';
    const { ingredients, priced } = d.costCoverage;
    if (!ingredients) return 'Для проданных позиций нет раскрытого состава рецептур — себестоимость по составу не считается.';
    if (priced < ingredients) {
      return `Средневзвешенная себестоимость задана для ${grouped(priced, 0)} из ${grouped(ingredients, 0)} ингредиентов состава, поэтому столбцы «по составу» занижены.`;
    }
    return `Себестоимость есть у всех ${grouped(ingredients, 0)} ингредиентов состава проданных позиций.`;
  });

  // ---------- склад ----------

  readonly stockCatDonut = computed(() => {
    const d = this.data();
    if (!d) return null;
    return buildDonut(
      d.stock.byCategory.map((c, i) => ({ label: c.name, value: c.value, color: PAL[i % PAL.length] })),
      200,
      36
    );
  });

  readonly stockCatRows = computed<RankRow[]>(() => {
    const d = this.data();
    if (!d) return [];
    return this.rankRows(
      d.stock.byCategory.map((c) => ({
        name: c.name,
        value: c.value,
        sub: `${grouped(c.items, 0)} позиц. · ниже минимума ${grouped(c.belowMin, 0)}`,
        tone: c.belowMin > 0 ? 'warn' : undefined,
      })),
      'money'
    );
  });

  readonly belowMinRows = computed<RankRow[]>(() => {
    const d = this.data();
    if (!d) return [];
    return d.stock.belowMin.slice(0, 12).map((r) => ({
      name: r.name,
      value: money(r.value),
      pct: r.min > 0 ? Math.min(100, (r.qty / r.min) * 100) : 0,
      color: r.qty <= 0 ? C.red : C.cost,
      tone: r.qty <= 0 ? ('bad' as const) : ('warn' as const),
      sub: `${grouped(r.qty, 3)} ${r.unit} при минимуме ${grouped(r.min, 3)} ${r.unit}`,
    }));
  });

  readonly stockTrendChart = computed<ChartFrame | null>(() => {
    const d = this.data();
    if (!d) return null;
    const rows = d.stock.trend;
    return buildChart(
      rows.map((r) => r.label),
      [
        { name: 'Приход', color: C.prof, kind: 'bar', fmt: 'money', values: rows.map((r) => r.receipts) },
        { name: 'Списание', color: C.red, kind: 'bar', fmt: 'money', values: rows.map((r) => r.writeoffs) },
        { name: 'Остаток на конец', color: C.dark, kind: 'line', fmt: 'money', values: rows.map((r) => r.closing) },
      ],
      { h: 250 }
    );
  });

  /** Топ позиций сырья: приход против списания в деньгах. */
  readonly flowChart = computed<ChartFrame | null>(() => {
    const d = this.data();
    const rows = d?.stock.flow ?? [];
    if (!d || !rows.length) return null;
    const short = (s: string): string => (s.length > 15 ? `${s.slice(0, 14)}…` : s);
    return buildChart(
      rows.map((r) => short(r.name)),
      [
        { name: 'Приход', color: C.prof, kind: 'bar', fmt: 'money', values: rows.map((r) => r.receivedValue) },
        { name: 'Списание', color: C.red, kind: 'bar', fmt: 'money', values: rows.map((r) => r.writtenValue) },
      ],
      {
        h: 260,
        tipLabels: rows.map(
          (r) =>
            `${r.name}: приход ${money(r.receivedValue)} (${grouped(r.receivedQty, 1)} ${r.unit}), списание ${money(r.writtenValue)} (${grouped(r.writtenQty, 1)} ${r.unit})`
        ),
      }
    );
  });

  /** Есть ли что показывать на кольце возраста запасов. */
  readonly hasAging = computed(() => (this.data()?.stock.aging.buckets ?? []).some((b) => b.value > 0));

  readonly agingChart = computed<ChartFrame | null>(() => {
    const d = this.data();
    if (!d || !d.stock.aging.buckets.length) return null;
    const labels = d.stock.aging.buckets.map((b) => b.label);
    const cats = d.stock.aging.byCategory.slice(0, 7);
    const rest = d.stock.aging.byCategory.slice(7);
    const series: Series[] = cats.map((c, i) => ({
      name: c.name,
      color: PAL[i % PAL.length],
      kind: 'bar',
      stacked: true,
      fmt: 'money',
      values: labels.map((_, j) => c.values[j] ?? null),
    }));
    if (rest.length) {
      series.push({
        name: 'Прочие категории',
        color: '#64748b',
        kind: 'bar',
        stacked: true,
        fmt: 'money',
        values: labels.map((_, j) => {
          const sum = rest.reduce((s, c) => s + (c.values[j] ?? 0), 0);
          return sum > 0 ? sum : null;
        }),
      });
    }
    return buildChart(labels, series, { h: 250, wideBars: true });
  });

  readonly agingRows = computed<RankRow[]>(() => {
    const d = this.data();
    if (!d) return [];
    return this.rankRows(
      d.stock.aging.buckets.map((b, i) => ({
        name: `Лежит ${b.label} ${b.label === '0–7' || b.label === '8–30' || b.label === '31–60' ? 'дней' : 'дней и больше'}`,
        value: b.value,
        color: i >= 3 ? C.red : i === 2 ? C.cost : C.prof,
        tone: i >= 3 ? ('warn' as const) : undefined,
        sub: `${grouped(b.items, 0)} позиц. · ${grouped(b.qty, 1)} кг`,
      })),
      'money'
    );
  });

  readonly turnoverChart = computed<ChartFrame | null>(() => {
    const d = this.data();
    if (!d || !d.stock.turnover.length) return null;
    const rows = d.stock.turnover;
    return buildChart(
      rows.map((r) => r.label),
      [
        { name: 'Оборачиваемость, раз', color: C.dark, kind: 'line', fmt: 'num', values: rows.map((r) => r.turns) },
        { name: 'Дней запаса', color: C.cost, kind: 'line', axis: 'right', dash: '6 4', fmt: 'num', values: rows.map((r) => r.days) },
      ],
      { h: 220 }
    );
  });

  // ---------- закупки ----------

  readonly purchaseChart = computed<ChartFrame | null>(() => {
    const d = this.data();
    if (!d) return null;
    const rows = d.purchases.months;
    return buildChart(
      rows.map((r) => r.label),
      [
        { name: 'Закуплено (без PDV)', color: C.rev, kind: 'bar', fmt: 'money', values: rows.map((r) => r.net) },
        { name: 'Накладных', color: C.dark, kind: 'line', axis: 'right', fmt: 'num', values: rows.map((r) => r.docs) },
      ],
      { h: 240 }
    );
  });

  readonly supplierRows = computed<RankRow[]>(() => {
    const d = this.data();
    if (!d) return [];
    return this.rankRows(
      d.purchases.suppliers.slice(0, 10).map((s) => ({
        name: s.name,
        value: s.net,
        sub: `${grouped(s.docs, 0)} накладных · ${grouped(s.items, 0)} строк · доля ${pct(s.sharePct)}`,
      })),
      'money'
    );
  });

  readonly purchaseCatDonut = computed(() => {
    const d = this.data();
    if (!d) return null;
    return buildDonut(
      d.purchases.categories.map((c, i) => ({ label: c.name, value: c.net, color: PAL[i % PAL.length] })),
      190,
      34
    );
  });

  /** Индекс закупочной цены: первый месяц периода = 100 %, дальше — relative к нему. */
  readonly priceIndexChart = computed<ChartFrame | null>(() => {
    const d = this.data();
    if (!d || !d.purchases.priceTrend.length) return null;
    const keys = d.purchases.periods.map((p) => p.key);
    const labels = d.purchases.periods.map((p) => p.label);
    const series: Series[] = d.purchases.priceTrend.slice(0, 8).map((m, i) => {
      const byKey = new Map(m.points.map((p) => [p.key, p.price]));
      let base: number | null = null;
      const values = keys.map((key) => {
        const price = byKey.get(key);
        if (price == null || price <= 0) return null;
        if (base == null) base = price;
        return (price / base) * 100;
      });
      return { name: `${m.name}, ${m.unit}`, color: PAL[i % PAL.length], kind: 'line' as const, fmt: 'pct' as const, values };
    });
    return buildChart(labels, series, { h: 260, dotRadius: 2.4 });
  });

  readonly priceRows = computed<RankRow[]>(() => {
    const d = this.data();
    if (!d) return [];
    const list = d.purchases.priceTrend.slice(0, 10).map((m) => {
      const pts = m.points.filter((p) => p.price > 0);
      const first = pts[0]?.price ?? null;
      const last = pts[pts.length - 1]?.price ?? null;
      const change = first && last ? ((last - first) / first) * 100 : null;
      return {
        name: m.name,
        value: Math.abs(change ?? 0),
        color: (change ?? 0) > 0 ? C.red : C.prof,
        tone: (change ?? 0) > 10 ? ('bad' as const) : (change ?? 0) < -10 ? ('ok' as const) : undefined,
        sub:
          change == null
            ? `одна закупка: ${money(last)} / ${m.unit}`
            : `${money(first)} → ${money(last)} за ${m.unit} · ${change > 0 ? '+' : '-'}${grouped(Math.abs(change), 1)} % · потратили ${money(m.spend)}`,
      };
    });
    return this.rankRows(list, 'pct');
  });

  // ---------- списания ----------

  readonly writeoffChart = computed<ChartFrame | null>(() => {
    const d = this.data();
    if (!d) return null;
    const rows = d.writeoffs.buckets;
    return buildChart(
      rows.map((r) => r.label),
      [
        { name: 'Списано, дин.', color: C.red, kind: 'bar', fmt: 'money', values: rows.map((r) => r.cost) },
        { name: 'Документов', color: C.dark, kind: 'line', axis: 'right', fmt: 'num', values: rows.map((r) => r.docs) },
      ],
      { h: 230 }
    );
  });

  readonly writeoffRows = computed<RankRow[]>(() => {
    const d = this.data();
    if (!d) return [];
    return this.rankRows(
      d.writeoffs.reasons.map((r) => ({
        name: r.label,
        value: r.cost,
        sub: `${grouped(r.docs, 0)} документ(ов) · ${grouped(r.qty, 1)} кг · доля ${pct(r.sharePct)}`,
      })),
      'money',
      [C.red, C.cost, C.prev, C.dark, C.teal]
    );
  });

  // ---------- вспомогательное ----------

  /** Список с полосой доли: максимум по модулю, минимум 2 % ширины, чтобы строку было видно. */
  private rankRows(
    list: { name: string; value: number; color?: string; sub?: string; tone?: RankRow['tone'] }[],
    fmt: 'money' | 'num' | 'kg' | 'pct',
    colors: string[] = PAL
  ): RankRow[] {
    const max = Math.max(...list.map((r) => Math.abs(r.value)), 1);
    return list.map((r, i) => ({
      name: r.name,
      value: fmtValue(r.value, fmt),
      pct: Math.max(2, (Math.abs(r.value) / max) * 100),
      color: r.color ?? colors[i % colors.length],
      sub: r.sub,
      tone: r.tone,
    }));
  }

  readonly unavailable = computed(() => this.data()?.unavailable ?? []);
}
