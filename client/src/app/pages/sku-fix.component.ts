import {
  ChangeDetectionStrategy,
  Component,
  EventEmitter,
  Input,
  OnInit,
  Output,
  inject,
  signal,
} from '@angular/core';
import { FormsModule } from '@angular/forms';
import { Router } from '@angular/router';
import { ApiService } from '../core/api.service';
import { currencySymbol } from '../core/currency';
import { httpErr } from '../core/format';
import { SalesReportAttentionRow } from '../core/models';
import { ToastService } from '../core/toast.service';
import { ModalComponent } from '../shared/modal.component';

type Mode = 'cost' | 'markup' | 'both';

interface FixRow extends SalesReportAttentionRow {
  selected: boolean;
  /** Значение, которое уйдёт в цену фасовки; null — не менять. */
  priceDraft: number | null;
  /** Себестоимость; в режиме наценки пересчитывается из цены. */
  costDraft: number | null;
  /** Наценка, % — только для ввода, в базу не сохраняется. */
  markupDraft: number | null;
}

function round2(n: number): number {
  return Math.round((n + Number.EPSILON) * 100) / 100;
}

/** Сербское число: точка — тысячи, запятая — дробная часть. */
function grouped(value: number, decimals: number): string {
  const fixed = Math.abs(value).toFixed(decimals);
  const [int, frac] = fixed.split('.');
  const head = int.replace(/\B(?=(\d{3})+(?!\d))/g, '.');
  return `${value < 0 ? '-' : ''}${head}${decimals ? ',' + frac : ''}`;
}

function money(value: number): string {
  return `${grouped(value, 2)}\u00A0${currencySymbol()}`;
}

function unitLabel(unit: string): string {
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

/**
 * Быстрое исправление цен и себестоимости из отчёта.
 *
 * Показывает проданные позиции без цены/себестоимости и даёт три формы ввода:
 * себестоимость, наценка (себестоимость считается из цены) и цена+себестоимость.
 * Массовое заполнение применяется к отмеченным строкам. Сохраняется в product_skus.
 */
@Component({
  selector: 'app-sku-fix',
  standalone: true,
  imports: [FormsModule, ModalComponent],
  templateUrl: './sku-fix.component.html',
  styleUrl: './sku-fix.component.css',
  changeDetection: ChangeDetectionStrategy.OnPush,
})
export class SkuFixComponent implements OnInit {
  @Input() rows: SalesReportAttentionRow[] = [];
  @Input() period = '';
  @Output() closed = new EventEmitter<void>();
  @Output() saved = new EventEmitter<number>();

  private api = inject(ApiService);
  private toast = inject(ToastService);
  private router = inject(Router);

  readonly mode = signal<Mode>('cost');
  readonly saving = signal(false);
  readonly err = signal('');

  list: FixRow[] = [];
  bulkValue: number | null = null;
  bulkPrice: number | null = null;
  bulkCost: number | null = null;

  readonly money = money;
  readonly unitLabel = unitLabel;

  ngOnInit(): void {
    this.list = this.rows.map((row) => ({
      ...row,
      selected: true,
      // В полях — суммы с копейками, как в отчёте; иначе 818.181818 выглядит сырым.
      priceDraft: row.price > 0 ? round2(row.price) : null,
      costDraft: row.cost > 0 ? round2(row.cost) : null,
      markupDraft:
        row.price > 0 && row.cost > 0 ? round2((row.price / row.cost - 1) * 100) : null,
    }));
    // Если у позиций нет цены, сразу открываем форму с ценой и себестоимостью.
    if (this.list.some((row) => row.missingPrice)) this.mode.set('both');
  }

  qtyText(row: FixRow): string {
    const decimals = row.unit === 'kg' || row.unit === 'l' ? 3 : 0;
    return `${grouped(row.qty, decimals)} ${unitLabel(row.unit)}`;
  }

  /** Наценка и прибыль по введённым значениям — за единицу позиции. */
  preview(row: FixRow): { markup: string; profit: string } | null {
    const price = row.priceDraft ?? row.price;
    const cost = row.costDraft ?? row.cost;
    if (!(price > 0) || !(cost > 0)) return null;
    return {
      markup: `${grouped(round2((price / cost - 1) * 100), 2)} %`,
      profit: money(round2(price - cost)),
    };
  }

  setMode(mode: Mode): void {
    if (mode === 'markup') {
      for (const row of this.list) {
        const price = row.priceDraft ?? row.price;
        const cost = row.costDraft ?? row.cost;
        row.markupDraft = price > 0 && cost > 0 ? round2((price / cost - 1) * 100) : null;
      }
    }
    this.err.set('');
    this.mode.set(mode);
  }

  /** Наценка пересчитывает себестоимость от текущей цены. */
  onMarkup(row: FixRow): void {
    const price = row.priceDraft ?? row.price;
    const markup = row.markupDraft;
    row.costDraft = markup != null && markup > -100 && price > 0
      ? round2(price / (1 + markup / 100))
      : null;
  }

  allSelected(): boolean {
    return this.list.length > 0 && this.list.every((row) => row.selected);
  }

  toggleAll(event: Event): void {
    const on = (event.target as HTMLInputElement).checked;
    for (const row of this.list) row.selected = on;
  }

  applyBulk(): void {
    this.err.set('');
    let touched = 0;

    if (this.mode() === 'both') {
      const price = this.bulkPrice != null && this.bulkPrice > 0 ? round2(this.bulkPrice) : null;
      const cost = this.bulkCost != null && this.bulkCost > 0 ? round2(this.bulkCost) : null;
      if (price == null && cost == null) {
        this.err.set('Укажите цену и/или себестоимость для массового заполнения');
        return;
      }
      for (const row of this.list) {
        if (!row.selected) continue;
        if (price != null) row.priceDraft = price;
        if (cost != null) row.costDraft = cost;
        touched++;
      }
    } else if (this.mode() === 'markup') {
      const markup = this.bulkValue;
      if (markup == null || markup <= -100) {
        this.err.set('Наценка должна быть больше −100 %');
        return;
      }
      for (const row of this.list) {
        if (!row.selected || !((row.priceDraft ?? row.price) > 0)) continue;
        row.markupDraft = markup;
        this.onMarkup(row);
        touched++;
      }
      if (!touched) this.err.set('У отмеченных позиций нет цены — задайте её в форме «Цена и себестоимость»');
    } else {
      const value = this.bulkValue;
      if (value == null || value <= 0) {
        this.err.set('Себестоимость должна быть больше нуля');
        return;
      }
      for (const row of this.list) {
        if (!row.selected) continue;
        row.costDraft = round2(value);
        touched++;
      }
    }

    if (this.mode() !== 'markup' && !touched) this.err.set('Отметьте позиции для заполнения');
  }

  /** Какие поля реально изменились — только их и отправляем. */
  changesOf(row: FixRow): { price?: number; costPrice?: number } | null {
    const out: { price?: number; costPrice?: number } = {};
    if (row.priceDraft != null && row.priceDraft > 0 && round2(row.priceDraft) !== round2(row.price)) {
      out.price = round2(row.priceDraft);
    }
    if (row.costDraft != null && row.costDraft > 0 && round2(row.costDraft) !== round2(row.cost)) {
      out.costPrice = round2(row.costDraft);
    }
    return Object.keys(out).length ? out : null;
  }

  changedCount(): number {
    return this.list.filter((row) => this.changesOf(row)).length;
  }

  /** Текст ошибки для недопустимых значений (пусто — всё в порядке). */
  invalid(): string {
    for (const row of this.list) {
      if (row.priceDraft != null && !(row.priceDraft > 0)) {
        return `Цена должна быть больше нуля · ${row.name}`;
      }
      if (row.costDraft != null && !(row.costDraft > 0)) {
        return `Себестоимость должна быть больше нуля · ${row.name}`;
      }
    }
    return '';
  }

  save(): void {
    const invalid = this.invalid();
    if (invalid) {
      this.err.set(invalid);
      return;
    }
    const items = this.list
      .map((row) => ({ packagingId: row.packagingId, changes: this.changesOf(row) }))
      .filter(
        (entry): entry is { packagingId: number; changes: { price?: number; costPrice?: number } } =>
          entry.changes !== null
      )
      .map((entry) => ({ packagingId: entry.packagingId, ...entry.changes }));
    if (!items.length) return;

    this.saving.set(true);
    this.err.set('');
    this.api.fixSkuPrices$(items).subscribe({
      next: (res) => {
        this.saving.set(false);
        this.toast.show(
          `Сохранено: ${res.updated} ${plural(res.updated, 'позиция', 'позиции', 'позиций')}`,
          'ok',
          2600
        );
        this.saved.emit(res.updated);
      },
      error: (e) => {
        this.saving.set(false);
        this.err.set(httpErr(e));
      },
    });
  }

  requestClose(): void {
    if (this.changedCount() > 0 && !window.confirm('Есть несохранённые изменения. Закрыть окно без сохранения?')) {
      return;
    }
    this.closed.emit();
  }

  /** Переход в рецептуры — с предупреждением о несохранённых правках. */
  goRecipes(): void {
    if (this.changedCount() > 0 && !window.confirm('Есть несохранённые изменения. Перейти в рецептуры без сохранения?')) {
      return;
    }
    void this.router.navigate(['/recipes']);
  }
}
