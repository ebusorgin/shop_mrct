import { ChangeDetectionStrategy, Component, ElementRef, inject, input } from '@angular/core';
import { ChartFrame } from '../shared/svg-chart';
import { downloadCardPng } from '../shared/png-export';
import { HintDirective } from '../shared/hint.directive';

/**
 * Карточка графика: заголовок, пояснение формулы («?»), легенда, само содержимое
 * и кнопка PNG. data-атрибуты карточки читаются при выгрузке, чтобы файл имел
 * тот же заголовок и легенду, что экран.
 */
@Component({
  selector: 'app-chart-card',
  standalone: true,
  imports: [HintDirective],
  changeDetection: ChangeDetectionStrategy.OnPush,
  styles: [
    `
      :host { display: block; background: var(--panel); border: 1px solid var(--border);
        border-radius: var(--radius); box-shadow: var(--shadow); padding: 12px 14px 14px; }
      .top { display: flex; align-items: flex-start; gap: 8px; }
      .ttl { flex: 1 1 auto; min-width: 0; }
      h4 { margin: 0; font-size: 13.5px; font-weight: 700; letter-spacing: .1px; }
      .sub { margin: 2px 0 0; font-size: 11.5px; color: var(--muted); line-height: 1.35; }
      .q { flex: 0 0 auto; width: 18px; height: 18px; border-radius: 50%; border: 1px solid var(--border);
        background: var(--bg); color: var(--muted); font-size: 11px; font-weight: 700; line-height: 16px;
        text-align: center; cursor: help; }
      .q:hover { color: var(--brand-blue-dark); border-color: var(--brand-blue); }
      .png { flex: 0 0 auto; min-height: 24px; padding: 0 8px; border: 1px solid var(--border);
        border-radius: 7px; background: #fff; color: var(--muted); font: inherit; font-size: 11px;
        font-weight: 700; cursor: pointer; }
      .png:hover { color: var(--brand-blue-dark); border-color: var(--brand-blue); }
      .lg { display: flex; flex-wrap: wrap; gap: 4px 12px; margin: 8px 0 2px; }
      .lg span { display: inline-flex; align-items: center; gap: 5px; font-size: 11px; color: var(--muted); }
      .lg i { width: 10px; height: 10px; border-radius: 3px; flex: 0 0 auto; }
      .lg i.line { height: 3px; border-radius: 2px; width: 14px; }
      .lg i.dash { background: repeating-linear-gradient(90deg, currentColor 0 4px, transparent 4px 7px); }
      .body { margin-top: 6px; }
      .note { margin: 8px 0 0; font-size: 11px; color: var(--muted); line-height: 1.4; }
      .note.warn { color: var(--amber); }
      .empty { margin: 10px 0; padding: 18px 10px; border: 1px dashed var(--border); border-radius: 8px;
        background: var(--bg); color: var(--muted); font-size: 12px; text-align: center; }
    `,
  ],
  template: `
    <div class="top">
      <div class="ttl">
        <h4>{{ title() }}</h4>
        @if (sub()) {
          <p class="sub">{{ sub() }}</p>
        }
      </div>
      @if (hint()) {
        <button
          class="q"
          type="button"
          [appHint]="hint()"
          hintTitle="Как считается"
          aria-label="Как считается этот график"
        >?</button>
      }
      <button class="png" type="button" (click)="png()" title="Скачать график картинкой (PNG)">PNG</button>
    </div>
    @if (chips().length) {
      <div class="lg">
        @for (l of chips(); track l.name) {
          <span><i [class.line]="l.kind === 'line'" [class.dash]="!!l.dash" [style.background]="l.color" [style.color]="l.color"></i>{{ l.name }}</span>
        }
      </div>
    }
    <div class="body">
      @if (!hasData()) {
        <p class="empty">{{ empty() }}</p>
      } @else {
        <ng-content />
      }
    </div>
    @if (note()) {
      <p class="note" [class.warn]="noteWarn()">{{ note() }}</p>
    }
  `,
})
export class ChartCardComponent {
  private host = inject(ElementRef<HTMLElement>);

  readonly title = input.required<string>();
  /** Подзаголовок: единицы и разрез — чтобы график читался без подсказки. */
  readonly sub = input('');
  /** Формула и источник данных во всплывающей подсказке «?». */
  readonly hint = input('');
  /** Ограничение или замечание по данным под графиком. */
  readonly note = input('');
  readonly noteWarn = input(false);
  readonly empty = input('Нет данных за выбранный период — график не рисуем, чтобы не выдумывать значения.');
  /** Ряды легенды: берём из рамки графика, чтобы цвета и названия не разъезжались. */
  readonly frame = input<ChartFrame | null>(null);
  readonly legend = input<{ name: string; color: string; dash?: string; kind?: 'bar' | 'line' }[]>([]);
  /** Имя файла PNG без расширения. */
  readonly file = input('grafik');
  /** Для карточек без svg-рамки (кольцо, список) — есть ли что показывать. */
  readonly ready = input<boolean | null>(null);

  chips(): { name: string; color: string; dash?: string; kind?: 'bar' | 'line' }[] {
    return this.legend().length ? this.legend() : (this.frame()?.legend ?? []);
  }

  hasData(): boolean {
    const ready = this.ready();
    if (ready != null) return ready;
    return this.frame()?.hasData ?? false;
  }

  png(): void {
    const el = this.host.nativeElement;
    el.dataset.title = this.title();
    el.dataset.sub = `${this.sub()}${this.sub() && this.note() ? ' · ' + this.note() : ''}`;
    el.dataset.file = this.file();
    downloadCardPng(el);
  }
}
