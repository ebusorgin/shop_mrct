import { ChangeDetectionStrategy, Component, inject, input, output, signal } from '@angular/core';
import { DatePipe, DecimalPipe } from '@angular/common';
import { FormsModule } from '@angular/forms';
import { finalize } from 'rxjs';
import { ApiService } from '../core/api.service';
import { httpErr } from '../core/format';
import type { OrderConflict, OrderDifference, OrderHistoryResult } from '../core/models';

@Component({
  selector: 'app-order-comparison',
  standalone: true,
  imports: [DatePipe, DecimalPipe, FormsModule],
  changeDetection: ChangeDetectionStrategy.OnPush,
  styles: [`
    details { padding:12px 16px; margin:0 0 14px }
    summary { cursor:pointer; font-weight:600 }
    section { border-top:1px solid var(--border); padding:12px 0; margin-top:10px }
    p { margin:8px 0 }
    .review { display:flex; align-items:center; flex-wrap:wrap; gap:10px; margin-top:10px }
    input { flex:1; min-width:12em }
    .issues { margin-top:10px; padding:10px; background:#fff7e2; color:#805000; border-radius:8px }
    .issues ul { margin:4px 0 0; padding-left:20px }
    .source { display:block; margin:4px 0 }
  `],
  template: `
    <details class="panel">
      <summary>Сверка с сохранёнными листами · на разборе {{ queue().length }}</summary>
      <p class="muted">Сверка использует локальную копию. Пустая ячейка сохраняет прежнее количество, ноль снимает позицию. Подтверждённые, выписанные и списанные заказы остаются без изменений.</p>
      <button type="button" class="btn sm" [disabled]="busy() || !date()" (click)="compare()">
        Сравнить за {{ date() | date:'dd.MM.yyyy' }}
      </button>
      @if (error()) { <p class="err" role="alert">{{ error() }}</p> }
      @if (notice()) { <p role="status">{{ notice() }}</p> }
      @if (preview(); as result) {
        @if (comparedDate === date() && result.comparison; as comparison) {
          @if (comparison.issues.length) {
            <div class="issues" role="alert">
              <b>Проверьте пропущенные значения в листе</b>
              <ul>
                @for (issue of comparison.issues; track $index) {
                  <li>{{ issue.date | date:'dd.MM.yyyy' }} · строка {{ issue.row }} · {{ issue.reason }}</li>
                }
              </ul>
            </div>
          }
          @for (change of comparison.changes; track change.storeId) {
            <section>
              <b>Магазин № {{ change.storeId }}</b>
              @if (change.reason) { <span class="badge amber">На сверку</span> {{ change.reason }} }
              @else { <span class="badge blue">Изменится заказ</span> }
              <p>{{ delta(change) }}</p>
              @for (cell of change.cells; track $index) {
                @if (cell.rounding) {
                  <small class="muted source">Строка {{ cell.row }} · фасовка № {{ cell.packagingId }} ·
                    {{ cell.value }} {{ cell.unit }} ≈ {{ cell.packs | number:'1.0-4' }} уп. →
                    {{ cell.packs + cell.rounding | number:'1.0-0' }} уп. после округления</small>
                }
              }
            </section>
          } @empty {
            <p>{{ result.orders ? 'В распознанных строках количества совпадают' : 'В копии нет распознанных заказов на выбранную дату' }}</p>
          }
          @if (comparison.changes.length) {
            <button type="button" class="btn primary" [disabled]="busy()" (click)="compare(comparison.token)">
              Применить открытые заказы и записать конфликты
            </button>
          }
        }
      }
      @for (item of queue(); track item.version) {
        <section>
          <b>{{ item.date | date:'dd.MM.yyyy' }} · магазин № {{ item.storeId }}</b>
          <small class="muted"> · лист · {{ item.login }} · {{ item.createdAt | date:'dd.MM.yyyy HH:mm' }}</small>
          <p>{{ item.reason }}</p>
          <p>{{ delta(item) }}</p>
          <div class="review">
            <input placeholder="Основание решения" [(ngModel)]="reasons[item.version]" aria-label="Основание решения">
            <button class="btn sm" [disabled]="busy() || !reasons[item.version]?.trim()" (click)="keep(item)">
              Оставить заказ и закрыть
            </button>
          </div>
        </section>
      }
    </details>
  `,
})
export class OrderComparisonComponent {
  private api = inject(ApiService);
  date = input.required<string | null>();
  changed = output<void>();
  preview = signal<OrderHistoryResult | null>(null);
  queue = signal<OrderConflict[]>([]);
  comparedDate = '';
  reasons: Partial<Record<string,string>> = {};
  notice = signal('');
  error = signal('');
  busy = signal(false);

  constructor() { this.refresh(); }

  private refresh(): void {
    this.api.orderConflicts$().subscribe({ next: data => this.queue.set(data), error: e => this.error.set(httpErr(e)) });
  }

  delta(item: OrderDifference): string {
    const before = new Map(item.before.map(i => [i.packagingId, i.qty]));
    const after = new Map(item.proposed.map(i => [i.packagingId, i.qty]));
    const deltas = new Map(item.deltas?.map(i => [i.packagingId, i.delta]));
    return [...new Set([...before.keys(), ...after.keys()])]
      .filter(id => before.get(id) !== after.get(id))
      .map(id => {
        const prev = before.get(id) ?? 0;
        const next = after.get(id) ?? 0;
        const diff = deltas.get(id) ?? next - prev;
        return `Фасовка № ${id} · ${prev} → ${next} уп. (${diff > 0 ? '+' : ''}${diff})`;
      }).join('  /  ');
  }

  compare(token?: string): void {
    const date = this.date();
    if (!date || this.busy() || (token && this.comparedDate !== date)) return;
    this.busy.set(true);
    this.error.set('');
    this.notice.set('');
    this.preview.set(null);
    this.api.compareOrders$(date, token).pipe(finalize(() => this.busy.set(false))).subscribe({
      next: data => {
        if (!token) {
          this.comparedDate = date;
          this.preview.set(data);
        } else {
          this.notice.set(`Изменено заказов — ${data.comparison?.applied ?? 0}. Проверьте очередь расхождений.`);
          this.refresh();
          this.changed.emit();
        }
      },
      error: e => this.error.set(httpErr(e)),
    });
  }

  keep(item: OrderConflict): void {
    const reason = this.reasons[item.version]?.trim();
    if (!reason || this.busy()) return;
    this.error.set('');
    this.busy.set(true);
    this.api.keepOrder$(item.id, reason, item.version).pipe(finalize(() => this.busy.set(false))).subscribe({
      next: () => { this.preview.set(null); this.refresh(); },
      error: e => {
        this.error.set(httpErr(e));
        if (e.status===409) this.refresh();
      },
    });
  }
}
