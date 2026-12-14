import { ChangeDetectionStrategy, Component, DestroyRef, computed, effect, inject, input, signal } from '@angular/core';
import { CommonModule } from '@angular/common';
import { RouterLink } from '@angular/router';
import { takeUntilDestroyed } from '@angular/core/rxjs-interop';
import { ApiService } from '../core/api.service';
import { EconomicsMonth, EconomicsReport } from '../core/models';
import { fmtMoney, httpErr } from '../core/format';

interface WaterfallBar {
  key: string;
  label: string;
  start: number;
  end: number;
  value: number;
  kind: 'total' | 'minus';
  color: string;
  x: number;
  y: number;
  h: number;
  valueText: string;
}

interface WaterfallModel {
  width: number;
  height: number;
  zeroY: number;
  bars: WaterfallBar[];
}

const MONTHS_SHORT = ['янв', 'фев', 'мар', 'апр', 'май', 'июн', 'июл', 'авг', 'сен', 'окт', 'ноя', 'дек'];

function monthLabel(key: string): string {
  const [y, m] = key.split('-').map(Number);
  return `${MONTHS_SHORT[(m ?? 1) - 1] ?? key} ${String(y).slice(2)}`;
}

function dmy(iso: string): string {
  const parts = iso.slice(0, 10).split('-');
  return parts.length === 3 ? `${parts[2]}.${parts[1]}.${parts[0]}` : iso;
}

/**
 * Вкладка «Экономика»: что остаётся у производства после сырья, труда и
 * постоянных расходов (аренда, электричество, налоги, прочие зарплаты).
 */
@Component({
  selector: 'app-reports-economics',
  standalone: true,
  imports: [CommonModule, RouterLink],
  changeDetection: ChangeDetectionStrategy.OnPush,
  template: `
    @if (err()) { <div class="err" role="alert">{{ err() }}</div> }

    @if (data(); as d) {
      <div class="warns">
        @if (d.overheads.monthlyTotal <= 0) {
          <div class="warn-line">
            Накладные расходы не заданы — экономика считает только сырьё и труд.
            Заполните <a routerLink="/settings">Настройки → Расходы производства</a>.
          </div>
        }
        @if (d.salary <= 0) {
          <div class="warn-line">
            Средняя зарплата не задана — человеко-часы есть, но стоимость труда 0.
            Задайте её в <a routerLink="/settings">Настройки → Труд и зарплата</a>.
          </div>
        }
        @if (d.coverage.missingRevenue > 0) {
          <div class="warn-line">
            Часть выручки без себестоимости: {{ money(d.coverage.missingRevenue) }} — материалы и остаток
            занижены. Исправьте цены/себестоимость в отчётах.
          </div>
        }
      </div>

      <div class="panel eco-hero">
        <div class="eco-head">
          <h3>Экономика производства</h3>
          <span class="muted small">{{ dmy(d.from) }} — {{ dmy(d.to) }} · глобально по производству</span>
        </div>

        <div class="eco-top">
          <div class="eco-money">
            <div class="eco-cap">Деньги в распоряжении</div>
            <div class="eco-sum" [class.neg]="d.totals.available < 0">{{ money(d.totals.available) }}</div>
            <div class="eco-sub">
              выручка {{ money(d.totals.revenue) }} − полная себестоимость {{ money(d.totals.fullCost) }}
              @if (d.totals.marginPct != null) { · маржа {{ pct(d.totals.marginPct) }} }
            </div>
          </div>
          <div class="eco-side">
            <div class="eco-row"><span>Сырьё</span><b>{{ money(d.totals.materials) }}</b></div>
            <div class="eco-row"><span>Труд</span><b>{{ money(d.totals.labor) }}</b><small>{{ d.totals.laborHours }} ч</small></div>
            <div class="eco-row"><span>Накладные</span><b>{{ money(d.totals.overhead) }}</b><small>{{ d.totals.perKg ? money(d.totals.perKg.overhead) + '/кг' : '' }}</small></div>
            <div class="eco-row"><span>Полная себестоимость</span><b>{{ money(d.totals.fullCost) }}</b><small>{{ d.totals.perKg ? money(d.totals.perKg.fullCost) + '/кг' : '' }}</small></div>
            <div class="eco-row"><span>Отгружено</span><b>{{ d.totals.weightKg }} кг</b><small>{{ d.totals.orders }} зак.</small></div>
          </div>
        </div>

        @if (wf(); as w) {
          <svg class="eco-wf" [attr.viewBox]="'0 0 ' + w.width + ' ' + w.height" role="img" aria-label="Из чего складываются деньги в распоряжении">
            <line [attr.x1]="10" [attr.x2]="w.width - 10" [attr.y1]="w.zeroY" [attr.y2]="w.zeroY" stroke="#9fb3c8" stroke-width="1" stroke-dasharray="4 4" />
            @for (b of w.bars; track b.key) {
              <rect [attr.x]="b.x" [attr.y]="b.y" [attr.width]="barWidth(w)" [attr.height]="b.h" [attr.fill]="b.color" rx="3" />
              <text [attr.x]="b.x + barWidth(w) / 2" [attr.y]="b.y - 6" text-anchor="middle" class="wf-val">{{ b.valueText }}</text>
              <text [attr.x]="b.x + barWidth(w) / 2" [attr.y]="w.height - 16" text-anchor="middle" class="wf-label">{{ b.label }}</text>
            }
          </svg>
          <div class="eco-note muted small">
            Накладные разнесены по дням периода: {{ money(d.totals.overhead) }} за период
            ({{ money(d.overheads.monthlyTotal) }} в месяц).
          </div>
        }
      </div>

      <div class="grid2">
        <div class="panel">
          <h3>Структура расходов</h3>
          <table class="tbl">
            <thead>
              <tr><th>Статья</th><th class="num">в месяц</th><th class="num">за период</th><th class="num">доля</th></tr>
            </thead>
            <tbody>
              <tr>
                <td>Сырьё</td><td class="num">—</td><td class="num">{{ money(d.totals.materials) }}</td>
                <td class="num">{{ share(d.totals.materials) }}</td>
              </tr>
              <tr>
                <td>Труд</td><td class="num">—</td><td class="num">{{ money(d.totals.labor) }}</td>
                <td class="num">{{ share(d.totals.labor) }}</td>
              </tr>
              @for (c of d.overheads.categories; track c.key) {
                <tr>
                  <td>{{ c.label }}</td>
                  <td class="num">{{ money(c.monthly) }}</td>
                  <td class="num">{{ money(c.total) }}</td>
                  <td class="num">{{ share(c.total) }}</td>
                </tr>
              }
              <tr class="total-row">
                <td>Итого</td><td class="num">—</td><td class="num">{{ money(d.totals.fullCost) }}</td><td class="num">100%</td>
              </tr>
            </tbody>
          </table>
        </div>

        <div class="panel">
          <h3>Деньги в распоряжении по месяцам</h3>
          @if (d.months.length) {
            <div class="months">
              @for (m of d.months; track m.key) {
                <div class="mcol" [title]="monthTip(m)">
                  <div class="mbar-box">
                    <div class="mbar" [class.neg]="m.available < 0" [style.height.%]="monthHeight(m.available)"></div>
                  </div>
                  <div class="mkey">{{ monthLabel(m.key) }}</div>
                  <div class="mval" [class.neg]="m.available < 0">{{ compact(m.available) }}</div>
                </div>
              }
            </div>
          } @else {
            <div class="muted small">За выбранный период отгрузок не было.</div>
          }
        </div>
      </div>
    } @else if (!err()) {
      <p class="muted">Считаем экономику…</p>
    }
  `,
  styles: [
    `
    .warns { display: flex; flex-direction: column; gap: 6px; margin-bottom: 10px; }
    .warn-line {
      padding: 8px 10px; border: 1px solid #ecd9a6; background: #fffaf0;
      border-radius: 8px; font-size: 12px; color: #7a5a00;
    }
    .eco-head { display: flex; align-items: baseline; justify-content: space-between; gap: 10px; flex-wrap: wrap; }
    .eco-head h3 { margin: 0; }
    .eco-top { display: grid; grid-template-columns: minmax(260px, 1fr) minmax(280px, 1fr); gap: 18px; margin-top: 12px; align-items: start; }
    .eco-money { padding: 12px 14px; border: 1px solid var(--border); border-radius: 10px; background: #fbfdff; }
    .eco-cap { font-size: 11px; font-weight: 700; letter-spacing: .3px; text-transform: uppercase; color: var(--muted); }
    .eco-sum { font-size: 30px; font-weight: 800; color: #1a8a4a; margin-top: 4px; font-variant-numeric: tabular-nums; }
    .eco-sum.neg { color: #e11b22; }
    .eco-sub { font-size: 11.5px; color: var(--muted); margin-top: 4px; }
    .eco-side { display: flex; flex-direction: column; gap: 6px; }
    .eco-row { display: flex; align-items: baseline; gap: 8px; font-size: 13px; border-bottom: 1px dashed #e6edf5; padding-bottom: 5px; }
    .eco-row span { color: var(--muted); flex: 1 1 auto; }
    .eco-row b { font-variant-numeric: tabular-nums; }
    .eco-row small { color: var(--muted); font-size: 11px; min-width: 64px; text-align: right; }
    .eco-wf { width: 100%; height: auto; margin-top: 14px; background: #fbfdff; border: 1px solid var(--border); border-radius: 10px; }
    .wf-val { font-size: 10.5px; fill: var(--text); font-variant-numeric: tabular-nums; }
    .wf-label { font-size: 11px; fill: var(--muted); }
    .eco-note { margin-top: 6px; }
    .total-row td { font-weight: 700; border-top: 1px solid var(--border); }
    .months { display: flex; align-items: stretch; gap: 6px; height: 210px; padding-top: 8px; overflow-x: auto; }
    .mcol { flex: 1 0 34px; min-width: 34px; display: flex; flex-direction: column; gap: 4px; align-items: center; }
    .mbar-box { flex: 1; display: flex; align-items: flex-end; width: 100%; }
    .mbar { width: 100%; min-height: 2px; border-radius: 3px 3px 0 0; background: #1a8a4a; }
    .mbar.neg { background: #e11b22; }
    .mkey { font-size: 10px; color: var(--muted); white-space: nowrap; }
    .mval { font-size: 9.5px; color: var(--muted); white-space: nowrap; font-variant-numeric: tabular-nums; }
    .mval.neg { color: #e11b22; }
    @media (max-width: 820px) {
      .eco-top { grid-template-columns: 1fr; }
      .months { height: 160px; }
    }
    `,
  ],
})
export class ReportsEconomicsComponent {
  private api = inject(ApiService);
  private destroyRef = inject(DestroyRef);

  readonly from = input.required<string>();
  readonly to = input.required<string>();

  data = signal<EconomicsReport | null>(null);
  err = signal('');
  loading = signal(false);

  readonly money = fmtMoney;
  readonly dmy = dmy;
  readonly monthLabel = monthLabel;
  readonly pct = (v: number | null): string => (v == null ? '—' : `${v.toFixed(1)}%`);

  private key = '';

  constructor() {
    effect(() => {
      const from = this.from();
      const to = this.to();
      if (!from || !to) return;
      const key = `${from}|${to}`;
      if (key === this.key) return;
      this.key = key;
      this.load(from, to);
    });
  }

  share(value: number): string {
    const d = this.data();
    if (!d || d.totals.fullCost <= 0) return '—';
    return `${((value / d.totals.fullCost) * 100).toFixed(1)}%`;
  }

  monthHeight(value: number): number {
    const months = this.data()?.months ?? [];
    const max = Math.max(1, ...months.map((m) => Math.abs(m.available)));
    return Math.max((Math.abs(value) / max) * 100, value ? 3 : 0);
  }

  /** Компактная сумма под столбцом месяца, чтобы подписи не наслаивались. */
  compact(value: number): string {
    const abs = Math.abs(value);
    const sign = value < 0 ? '−' : '';
    if (abs >= 1_000_000) return `${sign}${(abs / 1_000_000).toFixed(1)} млн`;
    if (abs >= 1_000) return `${sign}${Math.round(abs / 1_000)} тыс.`;
    return `${sign}${Math.round(abs)}`;
  }

  monthTip(m: EconomicsMonth): string {
    return [
      `${monthLabel(m.key)}: в распоряжении ${this.money(m.available)}`,
      `выручка ${this.money(m.revenue)}`,
      `сырьё ${this.money(m.materials)}`,
      `труд ${this.money(m.labor)} (${m.laborHours} ч)`,
      `накладные ${this.money(m.overhead)}`,
    ].join(' · ');
  }

  barWidth(w: WaterfallModel): number {
    const n = w.bars.length;
    const plot = w.width - 70 - 20;
    return (plot - 18 * (n - 1)) / n;
  }

  readonly wf = computed<WaterfallModel | null>(() => {
    const d = this.data();
    if (!d) return null;
    const t = d.totals;
    let run = t.revenue;
    const steps: { key: string; label: string; start: number; end: number; value: number; kind: 'total' | 'minus' }[] = [
      { key: 'revenue', label: 'Выручка', start: 0, end: t.revenue, value: t.revenue, kind: 'total' },
    ];
    const minus = (key: string, label: string, value: number): void => {
      const start = run;
      const end = run - value;
      run = end;
      steps.push({ key, label, start, end, value: -value, kind: 'minus' });
    };
    minus('materials', 'Сырьё', t.materials);
    minus('labor', 'Труд', t.labor);
    minus('overhead', 'Накладные', t.overhead);
    steps.push({ key: 'available', label: 'Остаток', start: 0, end: t.available, value: t.available, kind: 'total' });

    const width = 640;
    const height = 300;
    const padL = 70;
    const padR = 20;
    const padT = 28;
    const padB = 54;
    const plotW = width - padL - padR;
    const plotH = height - padT - padB;
    const values = steps.flatMap((s) => [s.start, s.end, 0]);
    const max = Math.max(...values, 1);
    const min = Math.min(...values, 0);
    const span = max - min || 1;
    const y = (v: number): number => padT + plotH - ((v - min) / span) * plotH;
    const gap = 18;
    const barW = (plotW - gap * (steps.length - 1)) / steps.length;
    const colors: Record<string, string> = {
      revenue: '#1f91d9',
      materials: '#e11b22',
      labor: '#d97706',
      overhead: '#b8860b',
      available: t.available >= 0 ? '#1a8a4a' : '#e11b22',
    };
    const bars: WaterfallBar[] = steps.map((s, i) => {
      const y1 = y(s.start);
      const y2 = y(s.end);
      return {
        ...s,
        color: colors[s.key] ?? '#1f91d9',
        x: padL + i * (barW + gap),
        y: Math.min(y1, y2),
        h: Math.max(2, Math.abs(y1 - y2)),
        valueText: `${s.kind === 'minus' ? '−' : ''}${this.money(Math.abs(s.value))}`,
      };
    });
    return { width, height, zeroY: y(0), bars };
  });

  private load(from: string, to: string): void {
    this.loading.set(true);
    this.err.set('');
    this.api.economicsReport$(from, to).pipe(takeUntilDestroyed(this.destroyRef)).subscribe({
      next: (d) => {
        this.data.set(d);
        this.loading.set(false);
      },
      error: (e: unknown) => {
        this.err.set(httpErr(e));
        this.loading.set(false);
      },
    });
  }
}
