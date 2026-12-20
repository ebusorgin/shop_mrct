import { Component, Input, Output, EventEmitter } from '@angular/core';
import { FormsModule } from '@angular/forms';
import { DecimalPipe } from '@angular/common';
import type { LotEntry, ReceiptPart } from '../core/models';

@Component({
  selector: 'app-receipt-parts',
  standalone: true,
  imports: [FormsModule, DecimalPipe],
  styles: [`
    :host { display:block; margin:10px 0; min-width:0 }
    .parts { display:grid; gap:8px; grid-template-columns:repeat(auto-fit,minmax(min(138px,100%),1fr)); align-items:end;
      padding:10px; background:var(--bg,#f5f7fa); border-radius:8px; margin:6px 0 }
    .parts label { display:grid; gap:4px; min-width:0; font-size:12px }
    input { width:100%; min-width:0; box-sizing:border-box }
    .parts .check { display:flex; align-items:center; min-height:34px }
    input[type=checkbox] { width:auto }
    .summary { display:flex; flex-wrap:wrap; gap:10px; align-items:center; font-size:13px }
  `],
  template: `
    @for (part of entry.parts || [entry]; track $index; let index = $index) {
      <div class="parts">
        @if (entry.parts) {
          <label>Часть {{ index+1 }}, {{ unit }}<input type="number" step="any" min="0" [(ngModel)]="part.qty" (ngModelChange)="changed.emit()"></label>
          <label>Цена за {{ unit }}<input type="number" step="any" min="0" [(ngModel)]="part.price" (ngModelChange)="changed.emit()"></label>
        }
        <label>Серия поставщика<input maxlength="80" [(ngModel)]="part.supplierBatch" (ngModelChange)="changed.emit()" placeholder="Неизвестна"></label>
        <label>Дата поступления<input type="date" [(ngModel)]="part.receivedOn" (ngModelChange)="changed.emit()"></label>
        <label>Годен до<input type="date" [disabled]="!!part.noExpiry" [(ngModel)]="part.expiresOn" (ngModelChange)="changed.emit()"></label>
        <label class="check"><input type="checkbox" [(ngModel)]="part.noExpiry" (ngModelChange)="toggle(part)">Бессрочное сырьё</label>
        <label class="check"><input type="checkbox" [(ngModel)]="part.held" (ngModelChange)="changed.emit()">Карантин</label>
        @if (entry.parts && entry.parts.length>1) {
          <button type="button" class="btn sm" (click)="remove(index)">Убрать часть</button>
        }
      </div>
      @if (!part.expiresOn && !part.noExpiry) {
        <small class="muted">Пока срок неизвестен, расход заблокирован.</small>
      }
    }
    <div class="summary">
      <button type="button" class="btn sm" (click)="add()">+ Разделить на партии</button>
      @if (entry.parts) {
        <span [class.err]="!matches()">Распределено {{ totalQty() | number:'1.0-9' }} из {{ entry.qty }} {{ unit }}
          · сумма {{ totalMoney() | number:'1.2-2' }} из {{ expected() | number:'1.2-2' }}</span>
      }
      @if (!opening) {
        <small class="muted">Пустая дата поступления означает сегодня по времени Белграда.</small>
      }
    </div>
  `,
})
export class ReceiptPartsComponent {
  @Input({required:true}) entry!: LotEntry;
  @Input() opening = false;
  @Input() unit = 'ед.';
  @Output() changed = new EventEmitter<void>();

  add() {
    const e = this.entry;
    if (!e.parts) {
      const { qty,price,supplierBatch,receivedOn,expiresOn,noExpiry,held } = e;
      e.parts = [{ qty,price,supplierBatch,receivedOn,expiresOn,noExpiry,held }];
    }
    e.parts.push({qty:null,price:e.price});
    this.changed.emit();
  }
  toggle(part: ReceiptPart) {
    if (part.noExpiry) part.expiresOn = '';
    this.changed.emit();
  }
  remove(index: number) {
    this.entry.parts?.splice(index,1);
    this.changed.emit();
  }
  totalQty() { return this.entry.parts?.reduce((sum,p)=>sum+(p.qty ?? 0),0) ?? 0; }
  totalMoney() { return this.entry.parts?.reduce((sum,p)=>sum+(p.qty ?? 0)*(p.price ?? 0),0) ?? 0; }
  expected() { return (this.entry.qty ?? 0)*(this.entry.price ?? 0); }
  matches() {
    return Math.abs(this.totalQty()-(this.entry.qty ?? 0))<1e-9 &&
      Math.round(this.totalMoney()*100)===Math.round(this.expected()*100);
  }
}
