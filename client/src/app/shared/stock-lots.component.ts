import { Component, EventEmitter, Input, OnInit, Output, inject, signal } from '@angular/core';
import { CommonModule } from '@angular/common';
import { FormsModule } from '@angular/forms';
import { RouterLink } from '@angular/router';
import { ApiService } from '../core/api.service';
import { AuthService } from '../core/auth.service';
import { fmtQty, fmtMoney, fmtCost, httpErr } from '../core/format';
import { lotBlockLabels } from '../core/lot-labels';
import { LotEntry, RawProductRef, StockCount, StockLot } from '../core/models';
import { ModalComponent } from './modal.component';
import { ReceiptPartsComponent } from './receipt-parts.component';

@Component({
  selector: 'app-stock-lots',
  standalone: true,
  imports: [CommonModule, FormsModule, RouterLink, ModalComponent, ReceiptPartsComponent],
  styles: [`
    .lot,.sheet { border:1px solid var(--line,#dde3ea); padding:14px; border-radius:10px; margin:10px 0 }
    .sheet { background:var(--bg,#f5f7fa) }
    .belt { display:flex; gap:8px 14px; align-items:center; flex-wrap:wrap; margin:6px 0 }
    .belt b { margin-right:auto }
    .fields { display:grid;grid-template-columns:repeat(auto-fit,minmax(min(190px,100%),1fr));gap:12px;align-items:end }
    .fields input,.fields select { min-width:0;max-width:100% }
    .reason { display:grid;gap:6px;margin:12px 0 }
    small { display:block;line-height:1.6;overflow-wrap:anywhere }
    .error { color:var(--red,#bd3131);margin:10px 0 }
  `],
  template: `
    <app-modal [wide]="true" [title]="'Партии · ' + product.name" (closed)="closed.emit()">
      @if (message()) { <p role="status">{{ message() }}</p> }
      @if (error()) { <p class="error" role="alert">{{ error() }}</p> }
      @if (count(); as c) {
        <div class="sheet">
          <b>Сверка №{{ c.id }} · {{ c.cutoff | date:'dd.MM.yyyy HH:mm:ss':'UTC' }} UTC</b>
          <p>Распределите {{ fmtQty(c.qty, unit) }} на сумму {{ fmtMoney(c.value) }} по фактическим партиям.
            Укажите подтверждённую дату получения каждой части. Складской остаток и сумма сохранятся.</p>
          <app-receipt-parts [entry]="entry" [unit]="unit" [opening]="true" />
          <label class="reason">Основание сверки<input [(ngModel)]="reason" placeholder="Инвентаризационная ведомость"></label>
          <div class="belt">
            <button class="btn primary" [disabled]="busy() || !reason.trim() || missingDates()" (click)="confirm(c)">Подтвердить партии</button>
            <button class="btn" [disabled]="busy()" (click)="count.set(null)">Отмена</button>
          </div>
        </div>
      }
      @if (selected(); as l) {
        <div class="sheet">
          <h3>Акт по партии №{{ l.id }} · {{ l.supplierBatch || 'серия неизвестна' }}</h3>
          <div class="fields">
            <label class="f">Операция
              <select [(ngModel)]="kind">
                @for (k of choices(l); track k) { <option [value]="k">{{ titles[k] }}</option> }
              </select>
            </label>
            @if (kind === 'verify') {
              <label class="f">Серия<input maxlength="80" [(ngModel)]="series"></label>
              <label class="f">Годен до<input type="date" [(ngModel)]="expiresOn" [disabled]="noExpiry"></label>
              @if (product.shelfLifeDays == null) {
                <label><input type="checkbox" [(ngModel)]="noExpiry" (ngModelChange)="expiresOn=''"> Бессрочное сырьё</label>
              }
            } @else if (quantitative()) {
              <label class="f">Количество, {{ unit }}<input type="number" min="0" step="any" [(ngModel)]="qty"></label>
              <span>{{ fmtCost(l.unitCost,unit) }} · всего {{ fmtMoney((qty || 0)*l.unitCost) }}</span>
            }
          </div>
          @if (quantitative()) {
            <small>Вне резерва {{ fmtQty(l.qtyLeft-l.reserved,unit) }}. Излишек создаёт отдельную партию с той же маркировкой.</small>
          }
          <label class="reason">Основание акта<input [(ngModel)]="reason" placeholder="Причина или номер документа"></label>
          <div class="belt">
            <button class="btn primary" [disabled]="busy() || !reason.trim() || (quantitative() && !(qty && qty>0))" (click)="approve(l)">Утвердить акт</button>
            <button class="btn" [disabled]="busy()" (click)="selected.set(null)">Отмена</button>
          </div>
        </div>
      } @else if (!count()) {
        @if (gap() > 0) {
          <div class="belt">
            <b>Без партий {{ fmtQty(gap(),unit) }}</b>
            @if (auth.isAdmin()) {
              <button class="btn primary" [disabled]="busy()" (click)="start()">Начать сверку</button>
            }
          </div>
        }
        @if (busy()) { <p class="muted">Загрузка…</p> }
        @for (l of lots(); track l.id) {
          <section class="lot">
            <div class="belt">
              <b>№{{ l.id }} · {{ l.supplierBatch || 'серия неизвестна' }}</b>
              @if (l.blocked) { <span class="badge amber">{{ labels[l.blocked] }}</span> }
              @else { <span class="badge green">Доступно {{ fmtQty(l.qtyLeft-l.reserved,unit) }}</span> }
            </div>
            <div class="belt">
              <span>Осталось {{ fmtQty(l.qtyLeft,unit) }} из {{ fmtQty(l.qty,unit) }}</span>
              @if (l.reserved) { <span>Резерв {{ fmtQty(l.reserved,unit) }}</span> }
              <span>{{ l.unitCost > 0 ? fmtCost(l.unitCost,unit) : 'Стоимость неизвестна' }}</span>
            </div>
            <small>Приход {{ l.receivedOn }} · {{ l.expiresOn ? 'годен до ' + l.expiresOn : l.expirySource === 'indefinite' ? 'бессрочно' : 'срок неизвестен' }}
              @if (l.held) { · карантин }
            </small>
            <small class="muted">
              @if (l.docType === 'waybill') { Накладная №{{ l.waybillNumber || l.docId }} · {{ l.supplier }} }
              @else if (l.docType === 'opening') { Начальная сверка №{{ l.docId }} }
              @else if (l.docType === 'surplus') { Излишек по акту №{{ l.docId }} }
              @else { {{ l.docType }} {{ l.docId }} }
              @if (l.status === 'reversed') { · сторно }
            </small>
            @for (a of l.acts; track a.id) {
              <small>Акт №{{ a.id }} · {{ a.at | date:'dd.MM.yyyy' }} · {{ titles[a.kind] }}
                @if (a.qty) { · {{ fmtQty(a.qty,unit) }} · {{ fmtMoney(a.qty*a.unitCost) }} }
                · {{ a.reason }}</small>
            }
            <div class="belt">
              <a routerLink="/stock" [queryParams]="{tab:'journal',lotId:l.id}" (click)="closed.emit()">Движения партии</a>
              <a routerLink="/production" [queryParams]="{lotId:l.id}" (click)="closed.emit()">Выпуски и точки</a>
              @if (l.docType==='waybill' && l.supplierBatch && l.status==='active') {
                <a routerLink="/production" [queryParams]="{seriesLotId:l.id}" (click)="closed.emit()">Вся серия поставщика</a>
              }
              @if (auth.isAdmin() && l.qtyLeft>0 && l.status==='active' && l.location==='central') {
                <button class="btn sm" [disabled]="busy()" (click)="select(l)">Оформить акт</button>
              }
            </div>
          </section>
        } @empty { @if (!busy() && !error()) { <p class="muted">По этой позиции зарегистрированных партий нет.</p> } }
      }
      <div modalFooter><button class="btn" (click)="closed.emit()">Закрыть</button></div>
    </app-modal>
  `,
})
export class StockLotsComponent implements OnInit {
  @Input({required:true}) product!: RawProductRef & {uncovered:number};
  @Output() closed = new EventEmitter<void>();
  @Output() changed = new EventEmitter<void>();
  private api = inject(ApiService);
  auth = inject(AuthService);
  fmtQty = fmtQty;
  fmtCost = fmtCost;
  fmtMoney = fmtMoney;
  labels = lotBlockLabels;
  titles: Record<string,string> = {
    shortage:'Недостача',surplus:'Излишек',loss:'Порча',return:'Возврат поставщику',
    hold:'Карантин',release:'Снять с карантина',verify:'Уточнить маркировку',
  };
  get unit() { return this.product.unitCode || 'ед.'; }
  lots = signal<StockLot[]>([]);
  count = signal<StockCount|null>(null);
  selected = signal<StockLot|null>(null);
  busy = signal(false);
  error = signal('');
  message = signal('');
  gap = signal(0);
  entry: LotEntry = {qty:null,price:null};
  reason = '';
  kind = '';
  series = '';
  expiresOn = '';
  noExpiry = false;
  qty: number|null = null;
  private key = '';

  ngOnInit() {
    this.gap.set(this.product.uncovered);
    this.load();
  }
  private begin() { this.busy.set(true); this.error.set(''); this.message.set(''); }
  private fail = (e: unknown) => { this.error.set(httpErr(e)); this.busy.set(false); };
  private load() {
    this.busy.set(true);
    this.api.stockLots$(this.product.id).subscribe({
      next: lots => { this.lots.set(lots); this.busy.set(false); }, error:this.fail,
    });
  }
  start() {
    this.begin();
    this.api.startCount$(this.product.id).subscribe({
      next: c => {
        const price = c.value/c.qty;
        this.entry = {qty:c.qty,price,parts:[{qty:c.qty,price}]};
        this.reason = '';
        this.count.set(c);
        this.busy.set(false);
      }, error:this.fail,
    });
  }
  missingDates() { return this.entry.parts?.some(p=>!p.receivedOn); }
  confirm(c:StockCount) {
    this.begin();
    this.api.confirmStockLots$(c.id,this.entry.parts!,this.reason).subscribe({
      next: res => {
        this.count.set(null);
        this.gap.set(0);
        this.finish('Подтверждено партий — ' + res.lotIds.length);
      }, error:this.fail,
    });
  }
  choices(l:StockLot) {
    const choices = ['verify', l.held ? 'release' : 'hold'];
    if (!this.gap() && l.unitCost>0) {
      choices.push('shortage','surplus','loss');
      if (l.docType==='waybill') choices.push('return');
    }
    return choices;
  }
  select(l:StockLot) {
    this.error.set(''); this.message.set('');
    this.key = crypto.randomUUID();
    this.kind = 'verify';
    this.qty = null;
    this.reason = this.series = this.expiresOn = '';
    this.noExpiry = false;
    this.selected.set(l);
  }
  quantitative() { return ['shortage','surplus','loss','return'].includes(this.kind); }
  approve(l:StockLot) {
    this.begin();
    this.api.lotAct$({key:this.key, lotId:l.id, kind:this.kind, reason:this.reason,
      ...(this.quantitative() ? {qty:this.qty} : {}),
      ...(this.kind==='verify' ? {supplierBatch:this.series,expiresOn:this.expiresOn,noExpiry:this.noExpiry} : {}),
    }).subscribe({
      next: res => { this.selected.set(null); this.finish('Утверждён акт №'+res.id); }, error:this.fail,
    });
  }
  private finish(text:string) {
    this.message.set(text);
    this.changed.emit();
    this.load();
  }
}
