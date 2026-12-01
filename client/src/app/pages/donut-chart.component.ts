import { ChangeDetectionStrategy, Component, input } from '@angular/core';
import { DonutSlice } from '../shared/svg-chart';

/** Кольцевая диаграмма структуры; в центре — итог, который подписывает вызывающий код. */
@Component({
  selector: 'app-donut-chart',
  standalone: true,
  changeDetection: ChangeDetectionStrategy.OnPush,
  styles: [
    `
      :host { display: block; }
      .wrap { display: flex; justify-content: center; }
      svg { width: 100%; max-width: 210px; height: auto; }
      path:hover { opacity: 0.82; }
    `,
  ],
  template: `
    <div class="wrap">
      <svg viewBox="0 0 200 200" role="img" [attr.aria-label]="centerLabel()">
        @for (s of slices(); track $index) {
          <path
            [attr.d]="s.d"
            [attr.fill]="s.fill"
            stroke="#ffffff"
            stroke-width="1.5"
            fill-rule="evenodd"
          ><title>{{ s.title }}</title></path>
        }
        @if (!slices().length) {
          <circle cx="100" cy="100" r="72" fill="none" stroke="#e6ecf4" stroke-width="30" />
        }
        <text x="100" y="94" text-anchor="middle" font-size="11" fill="#5b6b7d">{{ centerLabel() }}</text>
        <text x="100" y="112" text-anchor="middle" font-size="14" font-weight="700" fill="#16283a">{{ centerValue() }}</text>
      </svg>
    </div>
  `,
})
export class DonutChartComponent {
  readonly slices = input<DonutSlice[]>([]);
  readonly centerLabel = input('');
  readonly centerValue = input('');
}
