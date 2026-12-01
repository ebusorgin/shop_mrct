import { ChangeDetectionStrategy, Component, input } from '@angular/core';

export interface RankRow {
  name: string;
  /** Готовая подпись значения («312.500,00 дин.», «41,2 %»). */
  value: string;
  /** Ширина полосы, % от максимума в списке. */
  pct: number;
  color: string;
  sub?: string;
  tone?: 'ok' | 'bad' | 'warn';
}

/**
 * Список-рейтинг с полосой доли — плотная замена горизонтальным столбцам:
 * названия не наезжают друг на друга, а цифры читаются на любой ширине.
 */
@Component({
  selector: 'app-rank-list',
  standalone: true,
  changeDetection: ChangeDetectionStrategy.OnPush,
  styles: [
    `
      :host { display: block; }
      ul { list-style: none; margin: 0; padding: 0; }
      li { padding: 6px 0; border-bottom: 1px dashed var(--border); }
      li:last-child { border-bottom: 0; }
      .row { display: flex; align-items: baseline; gap: 8px; }
      .name { flex: 1 1 auto; min-width: 0; font-size: 12.5px; font-weight: 600; overflow: hidden;
        text-overflow: ellipsis; white-space: nowrap; }
      .val { flex: 0 0 auto; font-size: 12.5px; font-variant-numeric: tabular-nums; font-weight: 700; }
      .val.ok { color: var(--green); }
      .val.bad { color: var(--red); }
      .val.warn { color: var(--amber); }
      .track { height: 6px; margin-top: 4px; border-radius: 4px; background: rgba(20, 40, 70, .07); overflow: hidden; }
      .track i { display: block; height: 100%; border-radius: 4px; }
      .sub { margin-top: 3px; font-size: 11px; color: var(--muted); }
      .empty { padding: 14px 0; font-size: 12px; color: var(--muted); text-align: center;
        border: 1px dashed var(--border); border-radius: 8px; background: var(--bg); }
    `,
  ],
  template: `
    @if (!rows().length) {
      <p class="empty">{{ empty() }}</p>
    } @else {
      <ul>
        @for (r of rows(); track r.name) {
          <li>
            <div class="row">
              <span class="name" [title]="r.name">{{ r.name }}</span>
              <span class="val" [class.ok]="r.tone === 'ok'" [class.bad]="r.tone === 'bad'" [class.warn]="r.tone === 'warn'">{{ r.value }}</span>
            </div>
            <div class="track"><i [style.width.%]="r.pct" [style.background]="r.color"></i></div>
            @if (r.sub) {
              <p class="sub">{{ r.sub }}</p>
            }
          </li>
        }
      </ul>
    }
  `,
})
export class RankListComponent {
  readonly rows = input<RankRow[]>([]);
  readonly empty = input('Нет данных за выбранный период');
}
