import { ChangeDetectionStrategy, Component, input } from '@angular/core';
import { ChartFrame } from '../shared/svg-chart';

/**
 * Один комбинированный график (столбцы + линии) без внешних библиотек.
 * Геометрию считает buildChart(), здесь только разметка SVG и подписи.
 * Цвета заданы атрибутами, а не CSS-классами, чтобы PNG-выгрузка карточки
 * сохраняла вид без таблиц стилей страницы.
 */
@Component({
  selector: 'app-svg-chart',
  standalone: true,
  changeDetection: ChangeDetectionStrategy.OnPush,
  styles: [
    `
      :host { display: block; }
      svg { display: block; width: 100%; height: auto; }
    `,
  ],
  template: `
    @let f = frame();
    <svg [attr.viewBox]="'0 0 ' + f.w + ' ' + f.h" role="img" [attr.aria-label]="f.hasData ? 'График' : 'Нет данных'">
      @for (t of f.ticks; track $index) {
        <line [attr.x1]="f.x0" [attr.x2]="f.x1" [attr.y1]="t.y" [attr.y2]="t.y" stroke="#eaeef4" stroke-width="1" />
        <text [attr.x]="f.x0 - 8" [attr.y]="t.y + 3.5" text-anchor="end" font-size="10" fill="#8b95a7">{{ t.text }}</text>
      }
      @if (f.hasData) {
        <line [attr.x1]="f.x0" [attr.x2]="f.x1" [attr.y1]="f.zeroY" [attr.y2]="f.zeroY" stroke="#c9d2de" stroke-width="1" />
      }
      @for (a of f.areas; track $index) {
        <path [attr.d]="a.d" [attr.fill]="a.fill" fill-opacity="0.12" stroke="none"><title>{{ a.title }}</title></path>
      }
      @for (b of f.bars; track $index) {
        <rect [attr.x]="b.x" [attr.y]="b.y" [attr.width]="b.w" [attr.height]="b.h" [attr.fill]="b.fill" rx="2" class="bar">
          <title>{{ b.title }}</title>
        </rect>
      }
      @for (l of f.lines; track $index) {
        <path
          [attr.d]="l.d"
          fill="none"
          [attr.stroke]="l.stroke"
          [attr.stroke-width]="l.width"
          [attr.stroke-dasharray]="l.dash || null"
          stroke-linecap="round"
          stroke-linejoin="round"
        >
          <title>{{ l.title }}</title>
        </path>
      }
      @for (d of f.dots; track $index) {
        <circle [attr.cx]="d.cx" [attr.cy]="d.cy" [attr.r]="d.r" [attr.fill]="d.fill"><title>{{ d.title }}</title></circle>
      }
      @for (c of f.cats; track $index) {
        @if (c.text) {
          <text [attr.x]="c.x" [attr.y]="f.h - 10" text-anchor="middle" font-size="10" fill="#8b95a7">{{ c.text }}</text>
        }
      }
      @if (!f.hasData) {
        <text [attr.x]="(f.x0 + f.x1) / 2" [attr.y]="(f.y0 + f.y1) / 2" text-anchor="middle" font-size="12" fill="#98a2b3">
          {{ emptyText() }}
        </text>
      }
    </svg>
  `,
})
export class SvgChartComponent {
  readonly frame = input.required<ChartFrame>();
  readonly emptyText = input('Нет данных за выбранный период');
}
