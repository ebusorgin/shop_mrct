import { currencySymbol } from '../core/currency';

/**
 * Мини-движок SVG-графиков без внешних зависимостей.
 *
 * Все числа приходят уже посчитанными на сервере (services/charts-report.ts) —
 * здесь только геометрия. Значение null означает «данных нет»: точка не
 * рисуется, подмена нулём или экстраполяция запрещены.
 */

export type Fmt = 'money' | 'pct' | 'num' | 'kg';

export interface Series {
  name: string;
  color: string;
  values: (number | null)[];
  kind?: 'bar' | 'line';
  /** Bars of the same index are stacked into one column. */
  stacked?: boolean;
  dash?: string;
  /** Fill under a line down to the zero line. */
  area?: boolean;
  fmt?: Fmt;
  /** 'right' — независимая шкала (например кумулятивная доля поверх денег). */
  axis?: 'left' | 'right';
  /** Фиксированный максимум шкалы (например 100 для процентов доли). */
  max?: number;
}

export interface Tick {
  y: number;
  text: string;
}

export interface Bar {
  x: number;
  y: number;
  w: number;
  h: number;
  fill: string;
  title: string;
}

export interface Line {
  d: string;
  stroke: string;
  width: number;
  dash?: string;
  title: string;
}

export interface Dot {
  cx: number;
  cy: number;
  r: number;
  fill: string;
  title: string;
}

export interface ChartFrame {
  w: number;
  h: number;
  x0: number;
  x1: number;
  y0: number;
  y1: number;
  ticks: Tick[];
  cats: { x: number; text: string }[];
  bars: Bar[];
  areas: { d: string; fill: string; title: string }[];
  lines: Line[];
  dots: Dot[];
  zeroY: number;
  hasData: boolean;
  legend: { name: string; color: string; dash?: string; kind: 'bar' | 'line' }[];
}

/** Русское разделение разрядов: 1.337.037,25 — как в таблицах CRM. */
export function grouped(value: number, decimals: number): string {
  const fixed = Math.abs(value).toFixed(decimals);
  const [int, frac] = fixed.split('.');
  const head = int.replace(/\B(?=(\d{3})+(?!\d))/g, '.');
  return `${value < 0 ? '-' : ''}${head}${decimals ? ',' + frac : ''}`;
}

/** Полное значение для подсказки. */
export function fmtValue(value: number | null, fmt: Fmt): string {
  if (value == null) return 'нет данных';
  if (fmt === 'money') return `${grouped(value, 2)}\u00A0${currencySymbol()}`;
  if (fmt === 'pct') return `${grouped(value, 2)}\u00A0%`;
  if (fmt === 'kg') return `${grouped(value, Math.abs(value) >= 100 ? 1 : 3)}\u00A0кг`;
  return grouped(value, Number.isInteger(value) ? 0 : 2);
}

/** Компактная подпись оси. */
function axisText(value: number, fmt: Fmt): string {
  const abs = Math.abs(value);
  if (fmt === 'pct') return `${grouped(value, Number.isInteger(value) ? 0 : 1)}%`;
  if (fmt === 'kg') return abs >= 1000 ? `${grouped(value / 1000, abs >= 10000 ? 0 : 1)}\u00A0т` : grouped(value, abs >= 100 ? 0 : 1);
  if (fmt !== 'money') return grouped(value, Number.isInteger(value) ? 0 : 1);
  if (abs >= 1_000_000) return `${grouped(value / 1_000_000, 1)}\u00A0млн`;
  if (abs >= 10_000) return `${grouped(value / 1000, 0)}\u00A0тыс`;
  return grouped(value, 0);
}

/** Круглый максимум шкалы: 1/1.2/1.5/2/2.5/3/4/5/6/8 × 10^n. */
function niceStep(raw: number): number {
  if (!(raw > 0)) return 1;
  const exp = Math.floor(Math.log10(raw));
  const pow = Math.pow(10, exp);
  const norm = raw / pow;
  const steps = [1, 1.2, 1.5, 2, 2.5, 3, 4, 5, 6, 8, 10];
  for (const s of steps) if (norm <= s) return s * pow;
  return 10 * pow;
}

function bounds(values: (number | null)[], fixedMax?: number): { lo: number; hi: number } {
  let lo = 0;
  let hi = 0;
  for (const v of values) {
    if (v == null || !Number.isFinite(v)) continue;
    if (v > hi) hi = v;
    if (v < lo) lo = v;
  }
  if (fixedMax != null && fixedMax > 0) return { lo: Math.min(lo, 0), hi: fixedMax };
  if (hi === 0 && lo === 0) return { lo: 0, hi: 1 };
  const stepHi = niceStep(hi / 4);
  const stepLo = niceStep(Math.abs(lo) / 4);
  return { lo: lo < 0 ? -Math.ceil(-lo / stepLo) * stepLo : 0, hi: Math.ceil(hi / stepHi) * stepHi };
}

/**
 * Комбинированный график: группы/стопки столбцов + линии по той же оси X.
 * Один проход по данным: шкала, сетка, геометрия и подписи для наведения.
 */
export function buildChart(
  labels: string[],
  series: Series[],
  opts: { h?: number; ticks?: number; dotRadius?: number; wideBars?: boolean; tipLabels?: string[] } = {}
): ChartFrame {
  const tipOf = (i: number): string => opts.tipLabels?.[i] ?? labels[i];
  const w = 760;
  const h = opts.h ?? 250;
  const x0 = 58;
  const x1 = w - 14;
  const y0 = 16;
  const y1 = h - 30;
  const n = labels.length;
  const band = n > 0 ? (x1 - x0) / n : 0;
  const tickCount = opts.ticks ?? 4;

  const left = series.filter((s) => s.axis !== 'right');
  const right = series.filter((s) => s.axis === 'right');
  const stacked = left.filter((s) => s.stacked && s.kind !== 'line');
  const plain = left.filter((s) => !s.stacked || s.kind === 'line');

  const leftValues: (number | null)[] = [];
  for (const s of plain) leftValues.push(...s.values);
  const stackTotals: (number | null)[] = labels.map((_, i) => {
    let sum: number | null = null;
    for (const s of stacked) {
      const v = s.values[i];
      if (v == null) continue;
      sum = (sum ?? 0) + v;
    }
    return sum;
  });
  leftValues.push(...stackTotals);

  const lb = bounds(leftValues);
  const rb = bounds(right.map((s) => s.values).flat(), right.find((s) => s.max)?.max);

  const span = lb.hi - lb.lo || 1;
  const yOf = (v: number): number => y1 - ((v - lb.lo) / span) * (y1 - y0);
  const yOfRight = (v: number): number => {
    const rspan = rb.hi - rb.lo || 1;
    return y1 - ((v - rb.lo) / rspan) * (y1 - y0);
  };

  const ticks: Tick[] = [];
  for (let i = 0; i <= tickCount; i += 1) {
    const value = lb.lo + (span / tickCount) * i;
    const money = plain.concat(stacked).find((s) => s.fmt === 'money')?.fmt;
    ticks.push({ y: yOf(value), text: axisText(value, money ?? plain[0]?.fmt ?? stacked[0]?.fmt ?? 'num') });
  }

  const zeroY = yOf(0);
  const labelStep = Math.max(1, Math.ceil(n / (opts.wideBars ? 16 : 12)));
  const cats = labels.map((text, i) => ({ x: x0 + band * (i + 0.5), text: i % labelStep === 0 ? text : '' }));

  const bars: Bar[] = [];
  const barSeries = plain.filter((s) => s.kind !== 'line');
  const slot = band * 0.78;
  const per = barSeries.length > 0 ? slot / barSeries.length : slot;
  const maxBarW = 46;
  const barW = Math.min(maxBarW, Math.max(2, per - 1));

  barSeries.forEach((s, si) => {
    const fmt = s.fmt ?? 'num';
    const offset = x0 + band / 2 - slot / 2 + si * per + (per - barW) / 2;
    s.values.forEach((v, i) => {
      if (v == null || !Number.isFinite(v)) return;
      const y = yOf(Math.max(v, 0));
      const yBase = yOf(Math.min(v, 0));
      bars.push({
        x: offset + band * i,
        y,
        w: barW,
        h: Math.max(1, yBase - y),
        fill: s.color,
        title: `${tipOf(i)} · ${s.name}: ${fmtValue(v, fmt)}`,
      });
    });
  });

  const stackGroups: { x: number; w: number }[] = labels.map((_, i) => {
    const groupW = Math.min(maxBarW * 1.4, band * 0.62);
    return { x: x0 + band * (i + 0.5) - groupW / 2, w: groupW };
  });
  if (stacked.length > 0) {
    const acc = labels.map(() => 0);
    for (const s of stacked) {
      const fmt = s.fmt ?? 'num';
      s.values.forEach((v, i) => {
        if (v == null || !Number.isFinite(v)) return;
        const from = acc[i];
        const to = acc[i] + v;
        const y = yOf(Math.max(to, 0));
        const yBase = yOf(Math.min(to, 0));
        bars.push({
          x: stackGroups[i].x,
          y,
          w: stackGroups[i].w,
          h: Math.max(1, yBase - y),
          fill: s.color,
          title: `${tipOf(i)} · ${s.name}: ${fmtValue(v, fmt)}`,
        });
        acc[i] = to;
      });
    }
  }

  const lines: Line[] = [];
  const dots: Dot[] = [];
  const areas: { d: string; fill: string; title: string }[] = [];
  const lineSeries = left.concat(right).filter((s) => s.kind === 'line');
  for (const s of lineSeries) {
    const fmt = s.fmt ?? 'num';
    const map = s.axis === 'right' ? yOfRight : yOf;
    let d = '';
    let started = false;
    const segs: string[] = [];
    s.values.forEach((v, i) => {
      if (v == null || !Number.isFinite(v)) {
        if (started) { segs.push(d); d = ''; started = false; }
        return;
      }
      const x = x0 + band * (i + 0.5);
      const y = map(v);
      d += `${started ? 'L' : 'M'}${x.toFixed(1)},${y.toFixed(1)}`;
      started = true;
      dots.push({ cx: x, cy: y, r: opts.dotRadius ?? 3, fill: s.color, title: `${tipOf(i)} · ${s.name}: ${fmtValue(v, fmt)}` });
    });
    if (started) segs.push(d);
    if (!segs.length) continue;
    lines.push({ d: segs.join(' '), stroke: s.color, width: s.dash ? 2 : 2.4, dash: s.dash, title: s.name });
    if (s.area) {
      for (const seg of segs) {
        const first = /M([\d.]+),/.exec(seg)?.[1] ?? '0';
        const last = /(-?[\d.]+),(-?[\d.]+)$/.exec(seg);
        const lastX = last ? last[1] : first;
        areas.push({
          d: `${seg}L${lastX},${zeroY}L${first},${zeroY}Z`,
          fill: s.color,
          title: s.name,
        });
      }
    }
  }

  const hasData = bars.length > 0 || lines.length > 0;
  return {
    w,
    h,
    x0,
    x1,
    y0,
    y1,
    ticks,
    cats,
    bars,
    areas,
    lines,
    dots,
    zeroY,
    hasData,
    legend: series.map((s) => ({
      name: s.name,
      color: s.color,
      dash: s.dash,
      kind: s.kind === 'line' ? 'line' : 'bar',
    })),
  };
}

export interface DonutSlice {
  d: string;
  fill: string;
  title: string;
  pct: number;
  labelX: number;
  labelY: number;
}

/** Кольцевая диаграмма структуры; отрицательные значения не показываются. */
export function buildDonut(
  items: { label: string; value: number; color: string }[],
  size = 190,
  thickness = 34
): { slices: DonutSlice[]; total: number; r: number; c: number; inner: number } {
  const clean = items.filter((i) => Number.isFinite(i.value) && i.value > 0);
  const total = clean.reduce((s, i) => s + i.value, 0);
  const c = size / 2;
  const r = c - 4;
  const inner = Math.max(1, r - thickness);
  const slices: DonutSlice[] = [];
  let angle = -Math.PI / 2;
  if (total > 0) {
    for (const item of clean) {
      const share = item.value / total;
      const next = angle + share * Math.PI * 2;
      const large = share > 0.5 ? 1 : 0;
      const x0 = c + r * Math.cos(angle);
      const y0 = c + r * Math.sin(angle);
      const x1 = c + r * Math.cos(next);
      const y1 = c + r * Math.sin(next);
      const ix0 = c + inner * Math.cos(next);
      const iy0 = c + inner * Math.sin(next);
      const ix1 = c + inner * Math.cos(angle);
      const iy1 = c + inner * Math.sin(angle);
      const mid = (angle + next) / 2;
      slices.push({
        d:
          clean.length === 1
            ? `M${c - r},${c}A${r},${r} 0 1 1 ${c + r},${c}A${r},${r} 0 1 1 ${c - r},${c}Z` +
              `M${c - inner},${c}A${inner},${inner} 0 1 0 ${c + inner},${c}A${inner},${inner} 0 1 0 ${c - inner},${c}Z`
            : `M${x0.toFixed(1)},${y0.toFixed(1)}A${r},${r} 0 ${large} 1 ${x1.toFixed(1)},${y1.toFixed(1)}` +
              `L${ix0.toFixed(1)},${iy0.toFixed(1)}A${inner},${inner} 0 ${large} 0 ${ix1.toFixed(1)},${iy1.toFixed(1)}Z`,
        fill: item.color,
        title: `${item.label}: ${fmtValue(item.value, 'money')} (${grouped(share * 100, 1)}\u00A0%)`,
        pct: share * 100,
        labelX: c + ((r + inner) / 2) * Math.cos(mid),
        labelY: c + ((r + inner) / 2) * Math.sin(mid),
      });
      angle = next;
    }
  }
  return { slices, total, r, c, inner };
}

export interface ScatterPoint {
  cx: number;
  cy: number;
  r: number;
  fill: string;
  title: string;
}

/** Пузырьковая диаграмма: X — выручка, Y — наценка, радиус — вес отгрузок. */
export function buildScatter(
  points: { x: number; y: number; size: number; label: string; color: string; tip: string }[],
  opts: { h?: number; xFmt?: Fmt; yFmt?: Fmt } = {}
): {
  w: number;
  h: number;
  x0: number;
  x1: number;
  y0: number;
  y1: number;
  xTicks: { x: number; text: string }[];
  yTicks: Tick[];
  midX: number;
  midY: number;
  dots: ScatterPoint[];
  hasData: boolean;
} {
  const w = 760;
  const h = opts.h ?? 280;
  const x0 = 58;
  const x1 = w - 14;
  const y0 = 16;
  const y1 = h - 34;
  const xs = points.map((p) => p.x);
  const ys = points.map((p) => p.y);
  const xMax = niceStep(Math.max(...xs, 1));
  const yHi = niceStep(Math.max(...ys, 0) / 4) * 4;
  const yLo = Math.min(0, Math.floor(Math.min(...ys, 0) / 20) * 20);
  const ySpan = yHi - yLo || 1;
  const maxSize = Math.max(...points.map((p) => Math.abs(p.size)), 1);
  const dot: ScatterPoint[] = points.map((p) => ({
    cx: x0 + (p.x / xMax) * (x1 - x0),
    cy: y1 - ((p.y - yLo) / ySpan) * (y1 - y0),
    r: 4 + 16 * Math.sqrt(Math.abs(p.size) / maxSize),
    fill: p.color,
    title: p.tip,
  }));
  const xTicks = [0, 0.25, 0.5, 0.75, 1].map((f) => ({
    x: x0 + f * (x1 - x0),
    text: axisText(xMax * f, opts.xFmt ?? 'money'),
  }));
  const yTicks = [0, 1, 2, 3, 4].map((i) => {
    const value = yLo + (ySpan / 4) * i;
    return { y: y1 - ((value - yLo) / ySpan) * (y1 - y0), text: axisText(value, opts.yFmt ?? 'pct') };
  });
  return {
    w,
    h,
    x0,
    x1,
    y0,
    y1,
    xTicks,
    yTicks,
    midX: x0 + 0.5 * (x1 - x0),
    midY: y1 - ((0 - yLo) / ySpan) * (y1 - y0),
    dots: dot,
    hasData: dot.length > 0,
  };
}
