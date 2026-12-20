import { AuthService } from '../core/auth.service';
import { isBatch } from '../core/environment';
import { ChangeDetectionStrategy, Component, DestroyRef, computed, inject, signal } from '@angular/core';
import { takeUntilDestroyed } from '@angular/core/rxjs-interop';
import { ActivatedRoute, Router, RouterLink } from '@angular/router';
import { FormsModule } from '@angular/forms';
import { finalize } from 'rxjs';
import { ApiService } from '../core/api.service';
import { currencySymbol } from '../core/currency';
import { httpErr } from '../core/format';
import {
  PointCard,
  ProductCatalog,
  SalesReport,
  SalesReportGroup,
  SalesReportRow,
  StatisticsReport,
} from '../core/models';
import { HintDirective } from '../shared/hint.directive';
import { TabItem, TabStripComponent } from '../shared/tab-strip.component';
import { ReportsChartsComponent } from './reports-charts.component';
import { SkuFixComponent } from './sku-fix.component';
import { ReportsEconomicsComponent } from './reports-economics.component';

type Preset = 'month' | 'prev' | 'quarter' | 'year' | 'custom';

type SortKey =
  | 'name'
  | 'avgPrice'
  | 'qty'
  | 'packages'
  | 'orders'
  | 'positions'
  | 'revenue'
  | 'cost'
  | 'profit'
  | 'markupPct'
  | 'sharePct';

const GROUPS: SalesReportGroup[] = ['items', 'stores', 'catalogs', 'months'];
/** Вкладки раздела: четыре разреза отчёта, статистика, производство, месячная выгрузка и графики. */
type ReportTab = SalesReportGroup | 'statistics' | 'production' | 'monthly' | 'charts' | 'economics';
const TABS: ReportTab[] = [...GROUPS, 'statistics', 'production', 'monthly', 'charts', 'economics'];

const MONTHS = [
  'Январь', 'Февраль', 'Март', 'Апрель', 'Май', 'Июнь',
  'Июль', 'Август', 'Сентябрь', 'Октябрь', 'Ноябрь', 'Декабрь',
];

const MONTHS_SHORT = [
  'янв', 'фев', 'мар', 'апр', 'май', 'июн',
  'июл', 'авг', 'сен', 'окт', 'ноя', 'дек',
];

function pad(n: number): string {
  return String(n).padStart(2, '0');
}

function iso(d: Date): string {
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
}

/** Границы текущего месяца со сдвигом: 0 — этот месяц, -1 — прошлый. */
function monthRange(offset = 0): { from: string; to: string } {
  const now = new Date();
  const first = new Date(now.getFullYear(), now.getMonth() + offset, 1);
  const last = new Date(now.getFullYear(), now.getMonth() + offset + 1, 0);
  return { from: iso(first), to: iso(last) };
}

/** Последние три месяца включительно: с 1-го числа два месяца назад по конец текущего. */
function quarterRange(): { from: string; to: string } {
  const now = new Date();
  return {
    from: iso(new Date(now.getFullYear(), now.getMonth() - 2, 1)),
    to: iso(new Date(now.getFullYear(), now.getMonth() + 1, 0)),
  };
}

function yearRange(): { from: string; to: string } {
  const now = new Date();
  return {
    from: iso(new Date(now.getFullYear(), 0, 1)),
    to: iso(new Date(now.getFullYear(), 11, 31)),
  };
}

/** Сербское число: точка — тысячи, запятая — дробная часть (45.505,00). */
function grouped(value: number, decimals: number): string {
  const fixed = Math.abs(value).toFixed(decimals);
  const [int, frac] = fixed.split('.');
  const head = int.replace(/\B(?=(\d{3})+(?!\d))/g, '.');
  return `${value < 0 ? '-' : ''}${head}${decimals ? ',' + frac : ''}`;
}

/** Деньги в отчёте: группы разрядов и значок валюты из настроек. */
function money(value: number): string {
  return `${grouped(value, 2)}\u00A0${currencySymbol()}`;
}

/** Крупные суммы в KPI — компактно («15,55 млн дин.»), чтобы плитка не рвала слово. */
function moneyKpi(value: number): string {
  if (Math.abs(value) >= 10_000_000) {
    return `${grouped(value / 1_000_000, 2)}\u00A0млн\u00A0${currencySymbol()}`;
  }
  return money(value);
}

function pct(value: number | null): string {
  return value == null ? '—' : `${grouped(value, 2)}\u00A0%`;
}

function unitLabel(unit: string | null): string {
  if (unit === 'kg') return 'кг';
  if (unit === 'l') return 'л';
  if (unit === 'kom') return 'шт';
  return 'порц.';
}

function plural(n: number, one: string, few: string, many: string): string {
  const mod10 = n % 10;
  const mod100 = n % 100;
  if (mod10 === 1 && mod100 !== 11) return one;
  if (mod10 >= 2 && mod10 <= 4 && (mod100 < 12 || mod100 > 14)) return few;
  return many;
}

function dmy(value: string): string {
  const [y, m, d] = value.split('-');
  return `${d}.${m}.${y}`;
}

function monthTitle(key: string): string {
  const [y, m] = key.split('-').map(Number);
  const name = MONTHS[(m ?? 1) - 1] ?? key;
  return `${name} ${y ?? ''}`.trim();
}

/** Короткое имя месяца для оси графика: «янв». */
function shortMonth(key: string): string {
  const m = Number(key.split('-')[1]);
  return MONTHS_SHORT[(m ?? 1) - 1] ?? key;
}

/** Процент изменения к прошлому периоду с одним знаком. */
function deltaPct(current: number | null, previous: number | null): number | null {
  if (current == null || previous == null || previous === 0) return null;
  return Math.round((((current - previous) / previous) * 100 + Number.EPSILON) * 10) / 10;
}

/** Разница в процентных пунктах (для наценки). */
function deltaPp(current: number | null, previous: number | null): number | null {
  if (current == null || previous == null) return null;
  return Math.round((current - previous + Number.EPSILON) * 10) / 10;
}

/**
 * Отчёты офиса по продажам (отгрузкам) за период.
 * Один и тот же расчёт на сервере показывается в четырёх разрезах:
 * позиции (как в месячном отчёте по блюдам), магазины, каталоги и месяцы.
 */
@Component({
  selector: 'app-reports',
  standalone: true,
  imports: [
    FormsModule,
    RouterLink,
    TabStripComponent,
    HintDirective,
    SkuFixComponent,
    ReportsChartsComponent,
    ReportsEconomicsComponent,
  ],
  templateUrl: './reports.component.html',
  styleUrl: './reports.component.css',
  changeDetection: ChangeDetectionStrategy.OnPush,
})
export class ReportsComponent {
  readonly pilot = isBatch;
  readonly auth = inject(AuthService);
  private api = inject(ApiService);
  private route = inject(ActivatedRoute);
  private router = inject(Router);
  private destroyRef = inject(DestroyRef);

  private readonly initial = monthRange();

  readonly tabs: TabItem[] = [
    { id: 'items', label: 'По позициям', icon: '🥗', group: 'Продажи' },
    { id: 'stores', label: 'По магазинам', icon: '🏪', group: 'Продажи' },
    { id: 'catalogs', label: 'По каталогам', icon: '🗂️', group: 'Продажи' },
    { id: 'months', label: 'По месяцам', icon: '📅', group: 'Продажи' },
    { id: 'statistics', label: 'Статистика', icon: '📈' },
    { id: 'production', label: 'Производство', icon: '🏭', group: 'Выработка' },
    { id: 'monthly', label: 'Месячная выгрузка', icon: '📋', group: 'Выработка' },
    { id: 'charts', label: 'Графики', icon: '📊', group: 'Аналитика' },
    { id: 'economics', label: 'Экономика', icon: '💰', group: 'Аналитика' },
  ];

  readonly by = signal<ReportTab>('items');
  readonly preset = signal<Preset>('month');
  readonly from = signal(this.initial.from);
  readonly to = signal(this.initial.to);
  readonly storeId = signal<number | null>(null);
  readonly catalogId = signal<number | null>(null);

  readonly stores = signal<PointCard[]>([]);
  readonly catalogs = signal<ProductCatalog[]>([]);

  readonly data = signal<SalesReport | null>(null);
  /** Сводная статистика: один ответ со всеми разрезами и сравнением. */
  readonly stats = signal<StatisticsReport | null>(null);
  readonly loading = signal(false);
  readonly err = signal('');
  readonly sort = signal<{ key: SortKey; dir: 'asc' | 'desc' } | null>({ key: 'revenue', dir: 'desc' });
  /** Окно быстрого исправления цен и себестоимости. */
  readonly fixOpen = signal(false);
  /** Идёт скачивание файла месячной выгрузки. */
  readonly exporting = signal(false);

  /** Номер последнего запроса: ответы старых запросов не перетирают новые. */
  private seq = 0;
  /** Год для «По месяцам» раскрываем один раз за сессию, не споря с выбором пользователя. */
  private monthsExpanded = false;

  readonly totals = computed(() => this.stats()?.totals ?? this.data()?.totals ?? null);

  /** Итоговая средняя цена месячной выгрузки — среднее по строкам (как в исходной форме). */
  readonly monthlyAvgPrice = computed(() => {
    const list = this.data()?.rows ?? [];
    let sum = 0;
    let count = 0;
    for (const row of list) {
      if (row.avgPrice == null) continue;
      sum += row.avgPrice;
      count += 1;
    }
    return count > 0 ? Math.round((sum / count + Number.EPSILON) * 100) / 100 : null;
  });

  /** Сумма количества по строкам месячной выгрузки. */
  readonly monthlyQty = computed(() => {
    let sum = 0;
    for (const row of this.data()?.rows ?? []) {
      if (row.qty != null) sum += row.qty;
    }
    return Math.round((sum + Number.EPSILON) * 1000) / 1000;
  });

  readonly attention = computed(
    () => this.stats()?.attention ?? this.data()?.attention ?? []
  );

  /** Итоги предыдущего периода — для дельт в KPI и статистике. */
  readonly previous = computed(() => {
    if (this.by() === 'statistics' || this.by() === 'production') return this.stats()?.previous ?? null;
    return this.data()?.previous ?? null;
  });

  readonly previousLabel = computed(() => {
    const p = this.previous();
    return p ? `${dmy(p.from)} — ${dmy(p.to)}` : '';
  });

  readonly rows = computed<SalesReportRow[]>(() => {
    const list = this.data()?.rows ?? [];
    const s = this.sort();
    if (!s) return list;
    const sign = s.dir === 'asc' ? 1 : -1;
    const value = (r: SalesReportRow): string | number => {
      if (s.key === 'name') return r.name;
      const v = r[s.key];
      // Пустые значения (нет себестоимости) — всегда в конце списка.
      if (v == null) return s.dir === 'asc' ? Number.POSITIVE_INFINITY : Number.NEGATIVE_INFINITY;
      return v;
    };
    return [...list].sort((a, b) => {
      const va = value(a);
      const vb = value(b);
      if (typeof va === 'string' && typeof vb === 'string') {
        return va.localeCompare(vb, 'ru', { sensitivity: 'base' }) * sign;
      }
      return ((va as number) - (vb as number)) * sign;
    });
  });

  readonly maxRevenue = computed(() => {
    let max = 0;
    for (const r of this.rows()) max = Math.max(max, r.revenue);
    return max;
  });

  readonly periodLabel = computed(() => `${dmy(this.from())} — ${dmy(this.to())}`);

  readonly nameHead = computed(() => {
    switch (this.by()) {
      case 'items':
        return 'Позиция';
      case 'stores':
        return 'Магазин';
      case 'catalogs':
        return 'Каталог';
      case 'months':
        return 'Месяц';
      case 'statistics':
        return 'Позиция';
      case 'production':
        return 'Позиция';
      case 'monthly':
        return 'Элемент номенклатуры';
      case 'charts':
        return 'Период';
      case 'economics':
        return 'Период';
    }
  });

  readonly rowsLabel = computed(() => {
    const n = this.rows().length;
    return `${n} ${plural(n, 'строка', 'строки', 'строк')}`;
  });

  readonly ordersKpi = computed(() => {
    const t = this.totals();
    if (!t) return '';
    return `заказов · ${grouped(t.packages, 0)} ${plural(t.packages, 'упаковка', 'упаковки', 'упаковок')}`;
  });

  readonly title = computed(() => {
    switch (this.by()) {
      case 'items':
        return 'Продажи по позициям';
      case 'stores':
        return 'Продажи по магазинам';
      case 'catalogs':
        return 'Продажи по каталогам';
      case 'months':
        return 'Динамика по месяцам';
      case 'statistics':
        return 'Статистика продаж';
      case 'production':
        return 'Статистика производства';
      case 'monthly':
        return 'Месячная выгрузка';
      case 'charts':
        return 'Графики: продажи, себестоимость, склад и закупки';
      case 'economics':
        return 'Экономика производства';
    }
  });

  /** Месяцы для графика: заполняем пропуски между первым и последним месяцем с продажами. */
  readonly chartMonths = computed(() => {
    const s = this.stats();
    if (!s || !s.months.length) return [];
    const known = new Map(s.months.map((m) => [m.name, m]));
    const keys = s.months.map((m) => m.name).sort();
    const [sy, sm] = keys[0].split('-').map(Number);
    const [ey, em] = keys[keys.length - 1].split('-').map(Number);
    const out: { key: string; revenue: number; profit: number; cost: number; orders: number; weightKg: number }[] = [];
    let y = sy;
    let m = sm;
    while (y < ey || (y === ey && m <= em)) {
      const key = `${y}-${String(m).padStart(2, '0')}`;
      const row = known.get(key);
      out.push({
        key,
        revenue: row?.revenue ?? 0,
        profit: row?.profit ?? 0,
        cost: row?.cost ?? 0,
        orders: row?.orders ?? 0,
        weightKg: row?.weightKg ?? 0,
      });
      m += 1;
      if (m > 12) {
        m = 1;
        y += 1;
      }
    }
    return out;
  });

  readonly chartMax = computed(() => {
    let max = 0;
    for (const m of this.chartMonths()) max = Math.max(max, m.revenue, m.profit);
    return max || 1;
  });

  /** Подписываем не каждый столбик, чтобы ось не слипалась на длинном периоде. */
  readonly chartLabelStep = computed(() => Math.max(1, Math.ceil(this.chartMonths().length / 12)));

  readonly topItems = computed(() => (this.stats()?.items ?? []).slice(0, 10));

  readonly topItemMax = computed(() => {
    let max = 0;
    for (const item of this.topItems()) max = Math.max(max, item.revenue);
    return max || 1;
  });

  readonly catalogMax = computed(() => {
    let max = 0;
    for (const c of this.stats()?.catalogs ?? []) max = Math.max(max, c.revenue);
    return max || 1;
  });

  readonly avgCheck = computed(() => {
    const t = this.totals();
    return t && t.orders > 0 ? t.revenue / t.orders : null;
  });

  readonly previousAvgCheck = computed(() => {
    const p = this.previous()?.totals;
    return p && p.orders > 0 ? p.revenue / p.orders : null;
  });

  readonly revenueDelta = computed(() => deltaPct(this.totals()?.revenue ?? null, this.previous()?.totals.revenue ?? null));
  readonly profitDelta = computed(() => deltaPct(this.totals()?.profit ?? null, this.previous()?.totals.profit ?? null));
  readonly ordersDelta = computed(() => deltaPct(this.totals()?.orders ?? null, this.previous()?.totals.orders ?? null));
  readonly packagesDelta = computed(() => deltaPct(this.totals()?.packages ?? null, this.previous()?.totals.packages ?? null));
  readonly avgCheckDelta = computed(() => deltaPct(this.avgCheck(), this.previousAvgCheck()));
  readonly markupDelta = computed(() => deltaPp(this.totals()?.markupPct ?? null, this.previous()?.totals.markupPct ?? null));

  /** ---- производственные показатели ---- */
  readonly production = computed(() => this.stats()?.production ?? null);
  readonly weightKg = computed(() => this.totals()?.weightKg ?? 0);
  readonly weightDelta = computed(() =>
    deltaPct(this.weightKg() > 0 ? this.weightKg() : null, this.previous()?.totals.weightKg ?? null)
  );

  /** Доля себестоимости в выручке (food cost), %: чем ниже, тем эффективнее. */
  readonly foodCostPct = computed(() => {
    const t = this.totals();
    return t && t.revenue > 0 ? (t.cost / t.revenue) * 100 : null;
  });
  readonly previousFoodCostPct = computed(() => {
    const p = this.previous()?.totals;
    return p && p.revenue > 0 ? (p.cost / p.revenue) * 100 : null;
  });
  readonly foodCostDelta = computed(() => deltaPp(this.foodCostPct(), this.previousFoodCostPct()));

  readonly costPerKg = computed(() => {
    const t = this.totals();
    return t && t.weightKg > 0 ? t.cost / t.weightKg : null;
  });
  readonly revenuePerKg = computed(() => {
    const t = this.totals();
    return t && t.weightKg > 0 ? t.revenue / t.weightKg : null;
  });
  readonly profitPerKg = computed(() => {
    const t = this.totals();
    return t && t.profit != null && t.weightKg > 0 ? t.profit / t.weightKg : null;
  });
  readonly weightPerOrder = computed(() => {
    const t = this.totals();
    return t && t.orders > 0 ? t.weightKg / t.orders : null;
  });
  readonly weightPerDay = computed(() => {
    const p = this.production();
    return p && p.deliveryDays > 0 ? this.weightKg() / p.deliveryDays : null;
  });

  readonly topProfitItems = computed(() => {
    const list = (this.stats()?.items ?? []).filter((i) => i.profit != null && i.revenue > 0);
    return [...list].sort((a, b) => (b.profit ?? 0) - (a.profit ?? 0)).slice(0, 8);
  });
  readonly worstMarginItems = computed(() => {
    const list = (this.stats()?.items ?? []).filter(
      (i) => i.profit != null && i.cost > 0 && i.revenue > 0
    );
    return [...list].sort((a, b) => (a.markupPct ?? Number.MAX_VALUE) - (b.markupPct ?? Number.MAX_VALUE)).slice(0, 8);
  });
  readonly topProfitMax = computed(() => {
    let max = 0;
    for (const item of this.topProfitItems()) max = Math.max(max, item.profit ?? 0);
    return max || 1;
  });
  readonly weightChartMax = computed(() => {
    let max = 0;
    for (const m of this.chartMonths()) max = Math.max(max, m.weightKg);
    return max || 1;
  });

  readonly missingNote = computed(() => {
    const t = this.totals();
    if (!t || !t.missingPositions) return '';
    const what = plural(t.missingPositions, 'позиции', 'позиций', 'позиций');
    return `У ${t.missingPositions} ${what} не задана себестоимость (выручка ${money(t.missingRevenue)}). Валовая прибыль и наценка посчитаны без них.`;
  });

  readonly priceNote = computed(() => {
    const t = this.totals();
    if (!t || !t.missingPricePositions) return '';
    const what = plural(t.missingPricePositions, 'позиции', 'позиций', 'позиций');
    return `У ${t.missingPricePositions} ${what} не задана цена в фасовке — они вошли в отчёт с нулевой выручкой.`;
  });

  readonly money = money;
  readonly moneyKpi = moneyKpi;
  readonly pct = pct;
  readonly grouped = grouped;
  readonly currencySymbol = currencySymbol;
  readonly unitLabel = unitLabel;
  readonly plural = plural;
  readonly monthTitle = monthTitle;
  readonly shortMonth = shortMonth;

  /** Можно ли выгрузить текущий разрез в CSV. */
  readonly canExport = computed(() => {
    if (this.by() === 'economics') return false;
    return this.by() === 'statistics' || this.by() === 'production' ? !!this.stats() : this.rows().length > 0;
  });

  constructor() {
    this.route.paramMap.pipe(takeUntilDestroyed(this.destroyRef)).subscribe((pm) => {
      const raw = pm.get('tab') ?? 'items';
      const tab = (TABS as string[]).includes(raw) ? (raw as ReportTab) : 'items';
      if (tab !== raw) {
        void this.router.navigate(['/reports', tab], { replaceUrl: true });
        return;
      }
      // «По месяцам», «Статистика», «Производство» и «Графики» с месяцем в качестве периода
      // дают одну точку — раскрываем год.
      if ((tab === 'months' || tab === 'statistics' || tab === 'production' || tab === 'charts') && this.preset() === 'month' && !this.monthsExpanded) {
        this.monthsExpanded = true;
        const range = yearRange();
        this.preset.set('year');
        this.from.set(range.from);
        this.to.set(range.to);
      }
      this.by.set(tab);
      // Динамика и сводные разделы — хронологически; остальные — от большей выручки.
      this.sort.set(tab === 'months' || tab === 'statistics' || tab === 'production' ? null : { key: 'revenue', dir: 'desc' });
      // Не показываем данные другого разреза, пока грузится новый.
      if (tab === 'statistics' || tab === 'production') this.data.set(null);
      else this.stats.set(null);
      if (tab === 'charts' || tab === 'economics') {
        // У «Графиков» и «Экономики» свои запросы: склад/закупки и накладные расходы,
        // а не только продажи. Данные табличного отчёта здесь не нужны.
        this.data.set(null);
        this.stats.set(null);
        this.loading.set(false);
        return;
      }
      this.load();
    });

    this.api.points$().pipe(takeUntilDestroyed(this.destroyRef)).subscribe({
      next: (list) => this.stores.set(list),
      error: () => this.stores.set([]),
    });
    this.api.productCatalogs$().pipe(takeUntilDestroyed(this.destroyRef)).subscribe({
      next: (list) => this.catalogs.set(list),
      error: () => this.catalogs.set([]),
    });
  }

  private load(): void {
    if (this.by() === 'charts' || this.by() === 'economics') return;
    const from = this.from();
    const to = this.to();
    if (!from || !to) return;
    if (from > to) {
      this.err.set('Начало периода позже конца');
      this.data.set(null);
      this.stats.set(null);
      return;
    }
    const seq = ++this.seq;
    const params = { from, to, storeId: this.storeId(), catalogId: this.catalogId() };
    this.loading.set(true);

    if (this.by() === 'statistics' || this.by() === 'production') {
      this.api
        .statisticsReport$(params)
        .pipe(
          finalize(() => {
            if (seq === this.seq) this.loading.set(false);
          }),
          takeUntilDestroyed(this.destroyRef)
        )
        .subscribe({
          next: (s) => {
            if (seq !== this.seq) return;
            this.stats.set(s);
            this.data.set(null);
            this.err.set('');
          },
          error: (e) => {
            if (seq !== this.seq) return;
            this.err.set(httpErr(e));
            this.stats.set(null);
            this.data.set(null);
          },
        });
      return;
    }

    // Месячная выгрузка — свой разрез: элемент номенклатуры, количество в кг.
    const by = this.by() as SalesReportGroup;
    this.api
      .salesReport$({ ...params, by, compare: true })
      .pipe(
        finalize(() => {
          if (seq === this.seq) this.loading.set(false);
        }),
        takeUntilDestroyed(this.destroyRef)
      )
      .subscribe({
        next: (d) => {
          if (seq !== this.seq) return;
          this.data.set(d);
          this.stats.set(null);
          this.err.set('');
        },
        error: (e) => {
          if (seq !== this.seq) return;
          this.err.set(httpErr(e));
          this.data.set(null);
          this.stats.set(null);
        },
      });
  }

  applyPreset(preset: Exclude<Preset, 'custom'>): void {
    const range =
      preset === 'month' ? monthRange(0)
      : preset === 'prev' ? monthRange(-1)
      : preset === 'quarter' ? quarterRange()
      : yearRange();
    this.preset.set(preset);
    this.from.set(range.from);
    this.to.set(range.to);
    this.load();
  }

  setFrom(value: string): void {
    this.from.set(value);
    this.preset.set('custom');
    this.load();
  }

  setTo(value: string): void {
    this.to.set(value);
    this.preset.set('custom');
    this.load();
  }

  setStore(raw: string | number): void {
    const value = raw === '' || raw == null ? null : Number(raw);
    const next = value != null && Number.isInteger(value) && value > 0 ? value : null;
    if (next === this.storeId()) return;
    this.storeId.set(next);
    this.load();
  }

  setCatalog(raw: string | number): void {
    const value = raw === '' || raw == null ? null : Number(raw);
    const next = value != null && Number.isInteger(value) && value > 0 ? value : null;
    if (next === this.catalogId()) return;
    this.catalogId.set(next);
    this.load();
  }

  go(tab: string): void {
    if (tab === this.by()) return;
    void this.router.navigate(['/reports', tab]);
  }

  sortBy(key: SortKey): void {
    const current = this.sort();
    if (current?.key === key) {
      this.sort.set({ key, dir: current.dir === 'desc' ? 'asc' : 'desc' });
      return;
    }
    this.sort.set({ key, dir: key === 'name' ? 'asc' : 'desc' });
  }

  arrow(key: SortKey): string {
    const s = this.sort();
    if (!s || s.key !== key) return '';
    return s.dir === 'asc' ? '↑' : '↓';
  }

  label(row: SalesReportRow): string {
    return this.by() === 'months' ? monthTitle(row.name) : row.name;
  }

  qtyText(row: SalesReportRow): string {
    if (row.qty == null) return grouped(row.packages, 0);
    const decimals = row.unit === 'kg' || row.unit === 'l' ? 3 : 0;
    return `${grouped(row.qty, decimals)} ${unitLabel(row.unit)}`;
  }

  /** Число месячной выгрузки: значок валюты стоит в заголовке, в ячейках — только цифры. */
  monthlyNum(value: number | null, decimals = 2): string {
    return value == null ? '—' : grouped(value, decimals);
  }

  barWidth(row: SalesReportRow): number {
    const max = this.maxRevenue();
    return max > 0 ? Math.max(1, Math.round((row.revenue / max) * 100)) : 0;
  }

  /** «+12,3 %» / «−4,5 %» / «нет базы» для сравнения с прошлым периодом. */
  deltaText(value: number | null, suffix = '%'): string {
    if (value == null) return 'нет базы';
    return `${value > 0 ? '+' : ''}${grouped(value, 1)} ${suffix}`;
  }

  deltaClass(value: number | null, invert = false): string {
    if (value == null || value === 0) return '';
    const good = invert ? value < 0 : value > 0;
    return good ? 'up' : 'down';
  }

  /** Ширина/высота в процентах от максимума — для полосок и столбиков без графической библиотеки. */
  barPct(value: number, max: number): number {
    if (!(max > 0)) return 0;
    return Math.max(0, Math.min(100, (value / max) * 100));
  }

  statBar(value: number): number {
    return this.barPct(value, this.chartMax());
  }

  topItemBar(row: SalesReportRow): number {
    return this.barPct(row.revenue, this.topItemMax());
  }

  catalogBar(row: SalesReportRow): number {
    return this.barPct(row.revenue, this.catalogMax());
  }

  showChartLabel(index: number): boolean {
    return index % this.chartLabelStep() === 0;
  }

  /** ---- производство: подписи и полоски ---- */
  weightText(value: number): string {
    return `${grouped(value, 1)} кг`;
  }

  weightBar(value: number): number {
    return this.barPct(value, this.weightChartMax());
  }

  profitBar(row: SalesReportRow): number {
    return this.barPct(row.profit ?? 0, this.topProfitMax());
  }

  /** Доля себестоимости в выручке строки (food cost), %. */
  foodCostText(row: SalesReportRow): string {
    return row.revenue > 0 && row.cost > 0 ? pct((row.cost / row.revenue) * 100) : '—';
  }

  /** Полоска наценки для аутсайдеров: ширина относительно 100 %. */
  marginBar(row: SalesReportRow): number {
    return this.barPct(row.markupPct ?? 0, 100);
  }

  costPerKgText(): string {
    const value = this.costPerKg();
    return value == null ? '—' : money(value);
  }

  revenuePerKgText(): string {
    const value = this.revenuePerKg();
    return value == null ? '—' : money(value);
  }

  profitPerKgText(): string {
    const value = this.profitPerKg();
    return value == null ? '—' : money(value);
  }

  weightPerOrderText(): string {
    const value = this.weightPerOrder();
    return value == null ? '—' : this.weightText(value);
  }

  weightPerDayText(): string {
    const value = this.weightPerDay();
    return value == null ? '—' : this.weightText(value);
  }

  openFix(): void {
    if (this.attention().length > 0) this.fixOpen.set(true);
  }

  /** Окно исправления сохранило позиции — обновляем отчёт и предупреждения. */
  onFixed(): void {
    this.fixOpen.set(false);
    this.load();
  }

  /** CSV для Excel: BOM, «;» как разделитель, запятая в дробях. */
  exportCsv(): void {
    if (this.by() === 'monthly') {
      this.downloadMonthly();
      return;
    }
    if (this.by() === 'statistics' || this.by() === 'production') {
      const s = this.stats();
      if (s) this.exportStatisticsCsv(s, this.by() === 'production' ? 'proizvodstvo' : 'statistika', this.by() === 'production');
      return;
    }
    const d = this.data();
    if (!d || !d.rows.length) return;
    const by = this.by();
    const header =
      by === 'items'
        ? ['Позиция', 'Каталог', 'Ср. цена', 'Кол-во', 'Ед.', 'Выручка', 'Себестоимость', 'Валовая прибыль', 'Наценка, %', '% от выручки']
        : by === 'stores'
          ? ['Магазин', 'Заказов', 'Упаковок', 'Выручка', 'Себестоимость', 'Валовая прибыль', 'Наценка, %', '% от выручки']
          : by === 'catalogs'
            ? ['Каталог', 'Позиций', 'Упаковок', 'Выручка', 'Себестоимость', 'Валовая прибыль', 'Наценка, %', '% от выручки']
            : ['Месяц', 'Заказов', 'Упаковок', 'Выручка', 'Себестоимость', 'Валовая прибыль', 'Наценка, %', '% от выручки'];

    const num = (v: number | null, decimals = 2): string =>
      v == null ? '' : v.toFixed(decimals).replace('.', ',');

    const lines: string[][] = [header];
    for (const r of this.rows()) {
      const tail = [
        num(r.revenue),
        num(r.cost),
        num(r.profit),
        num(r.markupPct),
        num(r.sharePct),
      ];
      if (by === 'items') {
        lines.push([
          this.label(r),
          r.note,
          num(r.avgPrice),
          num(r.qty, 3),
          unitLabel(r.unit),
          ...tail,
        ]);
      } else if (by === 'stores') {
        lines.push([this.label(r), String(r.orders), String(r.packages), ...tail]);
      } else if (by === 'catalogs') {
        lines.push([this.label(r), String(r.positions), String(r.packages), ...tail]);
      } else {
        lines.push([this.label(r), String(r.orders), String(r.packages), ...tail]);
      }
    }

    const t = d.totals;
    const totalTail = [num(t.revenue), num(t.cost), num(t.profit), num(t.markupPct), num(100)];
    if (by === 'items') {
      lines.push(['Итого', '', num(null), num(null), '', ...totalTail]);
    } else if (by === 'stores') {
      lines.push(['Итого', String(t.orders), String(t.packages), ...totalTail]);
    } else if (by === 'catalogs') {
      lines.push(['Итого', String(t.positions), String(t.packages), ...totalTail]);
    } else {
      lines.push(['Итого', String(t.orders), String(t.packages), ...totalTail]);
    }

    this.downloadCsv(`otchet-${by}-${d.from}_${d.to}.csv`, lines);
  }

  /** Статистика в CSV: сводка и сравнение, затем все разрезы. */
  private exportStatisticsCsv(s: StatisticsReport, prefix = 'statistika', withProduction = false): void {
    const num = (v: number | null, decimals = 2): string =>
      v == null ? '' : v.toFixed(decimals).replace('.', ',');
    const avg = (t: { revenue: number; orders: number }): number | null =>
      t.orders > 0 ? t.revenue / t.orders : null;
    const t = s.totals;
    const p = s.previous.totals;
    const lines: string[][] = [];

    lines.push(['Показатель', 'Текущий период', 'Прошлый период']);
    lines.push(['Период', `${dmy(s.from)} — ${dmy(s.to)}`, `${dmy(s.previous.from)} — ${dmy(s.previous.to)}`]);
    lines.push(['Выручка', num(t.revenue), num(p.revenue)]);
    lines.push(['Себестоимость', num(t.cost), num(p.cost)]);
    lines.push(['Валовая прибыль', num(t.profit), num(p.profit)]);
    lines.push(['Наценка, %', num(t.markupPct), num(p.markupPct)]);
    lines.push(['Заказов', String(t.orders), String(p.orders)]);
    lines.push(['Упаковок', String(t.packages), String(p.packages)]);
    lines.push(['Средний чек', num(avg(t)), num(avg(p))]);
    lines.push([]);

    if (withProduction) {
      const prod = s.production;
      const perKg = (totals: typeof t): number | null => (totals.weightKg > 0 ? totals.cost / totals.weightKg : null);
      const revPerKg = (totals: typeof t): number | null => (totals.weightKg > 0 ? totals.revenue / totals.weightKg : null);
      const profitPerKg = (totals: typeof t): number | null =>
        totals.weightKg > 0 && totals.profit != null ? totals.profit / totals.weightKg : null;
      const foodCost = (totals: typeof t): number | null =>
        totals.revenue > 0 ? (totals.cost / totals.revenue) * 100 : null;

      lines.push(['Производство', '', '']);
      lines.push(['Выпуск, кг', num(t.weightKg, 1), num(p.weightKg, 1)]);
      lines.push(['Себестоимость за кг', num(perKg(t)), num(perKg(p))]);
      lines.push(['Выручка за кг', num(revPerKg(t)), num(revPerKg(p))]);
      lines.push(['Прибыль за кг', num(profitPerKg(t)), num(profitPerKg(p))]);
      lines.push(['Food cost, %', num(foodCost(t)), num(foodCost(p))]);
      lines.push(['Рецептур', String(prod.recipes)]);
      lines.push(['Рецептур с фасовкой', String(prod.recipesWithSku)]);
      lines.push(['Рецептур без фасовки', String(prod.recipesWithoutSku)]);
      lines.push(['Фасовок', String(prod.skus)]);
      lines.push(['Фасовок без продаж', String(prod.skusNoSales)]);
      lines.push(['Фасовок без себестоимости', String(prod.skusNoCost)]);
      lines.push(['Фасовок без цены', String(prod.skusNoPrice)]);
      lines.push(['Заявленные потери, % (среднее)', num(prod.avgLossPct)]);
      lines.push(['Заявленные потери, % (максимум)', num(prod.maxLossPct)]);
      lines.push(['Склад сейчас', num(prod.stockValue)]);
      lines.push(['Позиций ниже минимума', String(prod.lowStock)]);
      lines.push(['Дней с отгрузками', String(prod.deliveryDays)]);
      lines.push([]);
    }

    lines.push(['Месяц', 'Заказов', 'Упаковок', 'Вес, кг', 'Выручка', 'Себестоимость', 'Валовая прибыль', 'Наценка, %']);
    for (const m of s.months) {
      lines.push([
        monthTitle(m.name), String(m.orders), String(m.packages), num(m.weightKg, 1),
        num(m.revenue), num(m.cost), num(m.profit), num(m.markupPct),
      ]);
    }
    lines.push([]);

    lines.push(['Каталог', 'Позиций', 'Упаковок', 'Выручка', 'Себестоимость', 'Валовая прибыль', 'Наценка, %', '% от выручки']);
    for (const c of s.catalogs) {
      lines.push([
        c.name, String(c.positions), String(c.packages),
        num(c.revenue), num(c.cost), num(c.profit), num(c.markupPct), num(c.sharePct),
      ]);
    }
    lines.push([]);

    lines.push(['Магазин', 'Заказов', 'Упаковок', 'Выручка', 'Себестоимость', 'Валовая прибыль', 'Наценка, %', '% от выручки']);
    for (const st of s.stores) {
      lines.push([
        st.name, String(st.orders), String(st.packages),
        num(st.revenue), num(st.cost), num(st.profit), num(st.markupPct), num(st.sharePct),
      ]);
    }
    lines.push([]);

    lines.push(['Позиция', 'Каталог', 'Кол-во', 'Выручка', 'Себестоимость', 'Валовая прибыль', 'Наценка, %', '% от выручки']);
    for (const it of s.items) {
      lines.push([
        it.name, it.note, `${num(it.qty, 3)} ${unitLabel(it.unit)}`,
        num(it.revenue), num(it.cost), num(it.profit), num(it.markupPct), num(it.sharePct),
      ]);
    }

    this.downloadCsv(`${prefix}-${s.from}_${s.to}.csv`, lines);
  }

  /** Скачать месячную выгрузку в Excel: сервер собирает xlsx тем же расчётом «По позициям». */
  private downloadMonthly(): void {
    const from = this.from();
    const to = this.to();
    if (!from || !to || this.exporting()) return;
    this.exporting.set(true);
    this.err.set('');
    this.api
      .monthlyExport$({ from, to, storeId: this.storeId(), catalogId: this.catalogId() })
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
          a.download = match ? match[1] : `mesecna-vygruzka-${from}_${to}.xlsx`;
          a.click();
          setTimeout(() => URL.revokeObjectURL(url), 2000);
        },
        error: (e) => {
          const status = (e as { status?: number })?.status;
          this.err.set(`Не удалось сформировать выгрузку${status ? ` (${status})` : ''}`);
        },
      });
  }

  /** Скачивание CSV: BOM, «;» как разделитель, запятая в дробях — открывается в Excel. */
  private downloadCsv(fileName: string, lines: string[][]): void {
    const csv =
      '\ufeff' +
      lines
        .map((row) =>
          row
            .map((cell) => {
              const text = cell ?? '';
              return /[;"\n\r]/.test(text) ? `"${text.replace(/"/g, '""')}"` : text;
            })
            .join(';')
        )
        .join('\r\n');

    const blob = new Blob([csv], { type: 'text/csv;charset=utf-8' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = fileName;
    a.click();
    // ссылку освобождаем после старта скачивания, иначе Chrome может отменить файл
    setTimeout(() => URL.revokeObjectURL(url), 1000);
  }
}
