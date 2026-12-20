import { DatePipe } from '@angular/common';
import { Component, OnInit, inject, signal } from '@angular/core';
import { HttpClient } from '@angular/common/http';
import { FormsModule } from '@angular/forms';
import { firstValueFrom } from 'rxjs';
import { AuthService } from '../core/auth.service';
import { httpErr } from '../core/format';

interface StockRow {
  allocationId: number; storeId: number; store: string; number: string; date: string;
  batchId: number; skuId: number | null; name: string; expiresOn: string;
  accepted: number; onHand: number; frozen: number; available: number;
  writtenOff: number; returnedCenter: number; adjusted: number; blocked: boolean; inTransit: number;
}
interface LossEvent {
  id: number; allocationId: number; storeId: number; batchId: number; kind: string; qty: number;
  reasonCode: string; reason: string; createdAt: string; userName: string;
}
interface CountLine {
  allocationId: number; batchId: number; skuId: number | null; name: string; expiresOn: string;
  expected?: number; frozen?: number; counted?: number | null; delta?: number | null;
}
interface Count {
  id: number; storeId: number; status: string; startedAt: string; submittedAt: string | null;
  approvedAt: string | null; reason: string | null; items: CountLine[];
}

@Component({
  selector: 'app-store-losses',
  standalone: true,
  imports: [FormsModule, DatePipe],
  template: `
    <div class="bar">
      <h2>{{ store ? 'Потери, карантин и пересчёт' : 'Потери, карантин и пересчёт · все точки' }}</h2>
      <button class="btn sm" [disabled]="busy()" (click)="load()">Обновить</button>
    </div>
    @if (error()) { <p class="err" role="alert">{{ error() }}</p> }
    @if (info()) { <p class="status" role="status">{{ info() }}</p> }

    @if (!store) {
      <details class="panel">
        <summary>Отзыв серии поставщика</summary>
        <p class="muted">Заморозить все партии сырья и готовой продукции одной серии поставщика во всех точках.</p>
        <div class="fields">
          <label>ID партии сырья серии
            <input type="number" min="1" [(ngModel)]="recall.lotId">
          </label>
          <label class="grow">Основание
            <input type="text" maxlength="500" [(ngModel)]="recall.reason">
          </label>
        </div>
        <button class="btn danger" [disabled]="busy() || !recall.lotId || recall.reason.trim().length<3" (click)="saveRecall()">Заморозить серию</button>
      </details>
    }

    @if (stock().length === 0) {
      <p class="muted">Остатков в магазине нет</p>
    }
    @for (r of stock(); track r.allocationId) {
      <article class="panel">
        <div class="muted">{{ r.store }} · Накладная №{{ r.number }} от {{ r.date }}</div>
        <h3>{{ r.name }} · партия №{{ r.batchId }}</h3>
        <p>Годен до {{ r.expiresOn }} · Принято {{ r.accepted }} · На складе {{ r.onHand }} · Карантин {{ r.frozen }} · Доступно {{ r.available }}</p>
        @if (r.blocked) { <p class="err">Партия заблокирована или истёк срок</p> }
        @if (r.writtenOff || r.returnedCenter || r.adjusted) {
          <small class="muted">Списано {{ r.writtenOff }} · Возврат в центр {{ r.returnedCenter }} · Корректировка {{ r.adjusted }}</small>
        }
        @if (activeHold === r.allocationId) {
          <fieldset [disabled]="busy()">
            <div class="fields">
              <label>Количество<input type="number" min="1" max="999999" [(ngModel)]="holdDraft.qty"></label>
              <label>Основание
                <select [(ngModel)]="holdDraft.reasonCode">
                  <option value="spoilage">Порча</option>
                  <option value="expiry">Просрочка</option>
                  <option value="breakage">Бой</option>
                  <option value="other">Другое</option>
                </select>
              </label>
              <label class="grow">Причина<input type="text" maxlength="500" [(ngModel)]="holdDraft.reason"></label>
            </div>
            <div class="bar">
              <button class="btn primary" [disabled]="invalidHold(r)" (click)="saveHold(r)">Заморозить</button>
              <button class="btn" (click)="activeHold=0">Отмена</button>
            </div>
          </fieldset>
        } @else if (activeDecision === r.allocationId) {
          <fieldset [disabled]="busy()">
            <div class="fields">
              <label>Решение
                <select [(ngModel)]="decisionDraft.action" (ngModelChange)="resetDecisionCode()">
                  <option value="writeoff">Списать</option>
                  <option value="return">Вернуть в центр</option>
                  <option value="release">Снять с карантина</option>
                </select>
              </label>
              <label>Количество<input type="number" min="1" [max]="r.frozen" [(ngModel)]="decisionDraft.qty"></label>
              <label>Основание
                <select [(ngModel)]="decisionDraft.reasonCode">
                  @for (c of decisionCodes(); track c.value) { <option [value]="c.value">{{ c.label }}</option> }
                </select>
              </label>
              <label class="grow">Причина<input type="text" maxlength="500" [(ngModel)]="decisionDraft.reason"></label>
            </div>
            <div class="bar">
              <button class="btn primary" [disabled]="invalidDecision(r)" (click)="saveDecision(r)">Подтвердить решение</button>
              <button class="btn" (click)="activeDecision=0">Отмена</button>
            </div>
          </fieldset>
        } @else {
          <div class="bar">
            @if (r.available > 0) {
              <button class="btn sm" [disabled]="busy()" (click)="openHold(r)">В карантин</button>
            }
            @if (!store && auth.isAdmin() && r.frozen > 0) {
              <button class="btn sm" [disabled]="busy()" (click)="openDecision(r)">Решение по карантину</button>
            }
            @if (!store && auth.isAdmin() && r.frozen > 0) {
              <small class="muted">Карантин {{ r.frozen }} уп. ждёт списания, возврата или снятия</small>
            }
          </div>
        }
      </article>
    }

    @if (store && stock().length) {
      <div class="bar">
        <button class="btn primary" [disabled]="busy()" (click)="startCount()">Начать слепой пересчёт</button>
        <span class="muted">Количество вводится по факту, ожидаемое скрыто до утверждения</span>
      </div>
    }
    @if (counts().length) {
      <h3>Пересчёты</h3>
      @for (c of counts(); track c.id) {
        <article class="panel">
          <div class="muted">Пересчёт №{{ c.id }} · {{ c.startedAt | date:'dd.MM.yyyy HH:mm' }} · {{ statusLabel(c.status) }}</div>
          @if (c.reason) { <p>Основание: {{ c.reason }}</p> }
          @for (line of c.items; track line.allocationId) {
            <div class="line">
              <span class="grow">{{ line.name }} · партия №{{ line.batchId }} · до {{ line.expiresOn }}</span>
              @if (c.status === 'counting' && store) {
                <label>Факт, уп.
                  <input type="number" min="0" max="999999" [(ngModel)]="line.counted">
                </label>
              } @else {
                @if (line.expected !== undefined) { <span>Ожидалось {{ line.expected }}</span> }
                @if (line.counted !== undefined && line.counted !== null) { <span>Факт {{ line.counted }}</span> }
                @if (line.delta !== undefined && line.delta !== null && line.delta !== 0) {
                  <b [class.red]="line.delta < 0">Отклонение {{ line.delta > 0 ? '+' : '' }}{{ line.delta }}</b>
                }
              }
            </div>
          }
          @if (c.status === 'counting' && store) {
            <button class="btn primary" [disabled]="busy() || !countReady(c)" (click)="submitCount(c)">Отправить пересчёт</button>
          } @else if (c.status === 'submitted' && !store && auth.isAdmin()) {
            <div class="bar">
              <input type="text" maxlength="500" placeholder="Основание утверждения" [(ngModel)]="approveReason[c.id]">
              <button class="btn primary" [disabled]="busy() || !approveReady(c)" (click)="approveCount(c)">Утвердить пересчёт</button>
            </div>
          } @else if (c.status === 'submitted') {
            <p class="muted">Ожидает утверждения офисом</p>
          }
        </article>
      }
    }

    @if (events().length) {
      <details>
        <summary>История потерь и карантина · {{ events().length }}</summary>
        @for (e of events(); track e.id) {
          <p class="small">{{ e.createdAt | date:'dd.MM.yyyy HH:mm' }} · {{ e.storeId ? 'точка ' + e.storeId + ' · ' : '' }}{{ kindLabel(e.kind) }} {{ e.qty }} уп. · {{ codeLabel(e.reasonCode) }} · {{ e.reason }} · {{ e.userName }}</p>
        }
      </details>
    }
  `,
  styles: [`
    article{margin:12px 0;padding:16px;overflow-wrap:anywhere}
    fieldset{border:0;padding:0;min-width:0}
    .fields{display:grid;gap:10px;grid-template-columns:repeat(auto-fit,minmax(130px,1fr))}
    .fields .grow{grid-column:1/-1}
    label,input,select{display:block;max-width:100%;min-width:0}
    input,select{box-sizing:border-box;width:100%;margin:6px 0 12px}
    .bar{display:flex;align-items:center;gap:10px;flex-wrap:wrap}
    .bar input{width:auto;flex:1 1 220px;margin:0}
    .line{display:flex;gap:12px;align-items:center;flex-wrap:wrap;padding:6px 0;border-bottom:1px solid var(--border)}
    .line label{display:flex;align-items:center;gap:6px;margin:0}
    .line input{width:90px;margin:0}
    .grow{flex:1 1 180px}
    .small{font-size:12px}
    .red{color:var(--red)}
  `],
})
export class StoreLossesComponent implements OnInit {
  readonly auth = inject(AuthService);
  readonly store = this.auth.isStoreUser();
  private http = inject(HttpClient);
  private base = '/api/losses';

  stock = signal<StockRow[]>([]);
  events = signal<LossEvent[]>([]);
  counts = signal<Count[]>([]);
  error = signal('');
  info = signal('');
  busy = signal(false);

  activeHold = 0;
  holdDraft = { qty: 1, reasonCode: 'spoilage', reason: '', key: '' };
  activeDecision = 0;
  decisionDraft = { action: 'writeoff', qty: 1, reasonCode: 'spoilage', reason: '', key: '' };
  recall: { lotId: number | null; reason: string } = { lotId: null, reason: '' };
  approveReason: Record<number, string> = {};

  ngOnInit() { void this.load(); }

  async load() {
    this.busy.set(true); this.error.set('');
    try {
      const [stock, events, counts] = await Promise.all([
        firstValueFrom(this.http.get<StockRow[]>(this.base)),
        firstValueFrom(this.http.get<LossEvent[]>(this.base + '/events')),
        firstValueFrom(this.http.get<Count[]>(this.base + '/counts')),
      ]);
      this.stock.set(stock); this.events.set(events); this.counts.set(counts);
    } catch (e) { this.error.set(httpErr(e)); }
    finally { this.busy.set(false); }
  }

  private async post(path: string, body: object, message: string) {
    if (this.busy()) return;
    this.busy.set(true); this.error.set(''); this.info.set('');
    try {
      await firstValueFrom(this.http.post(this.base + path, body));
      this.info.set(message);
      this.activeHold = 0; this.activeDecision = 0;
      await this.load();
    } catch (e) { this.error.set(httpErr(e)); }
    finally { this.busy.set(false); }
  }

  openHold(r: StockRow) {
    this.activeDecision = 0; this.activeHold = r.allocationId; this.error.set('');
    this.holdDraft = { qty: Math.min(r.available, 1), reasonCode: 'spoilage', reason: '', key: crypto.randomUUID() };
  }
  invalidHold(r: StockRow) {
    const d = this.holdDraft;
    return !Number.isInteger(d.qty) || d.qty < 1 || d.qty > r.available || d.reason.trim().length < 3;
  }
  saveHold(r: StockRow) {
    if (this.invalidHold(r)) return;
    void this.post('/hold', { allocationId: r.allocationId, qty: this.holdDraft.qty, reasonCode: this.holdDraft.reasonCode,
      reason: this.holdDraft.reason.trim(), key: this.holdDraft.key }, 'Количество отправлено в карантин');
  }

  openDecision(r: StockRow) {
    this.activeHold = 0; this.activeDecision = r.allocationId; this.error.set('');
    this.decisionDraft = { action: 'writeoff', qty: r.frozen, reasonCode: 'spoilage', reason: '', key: crypto.randomUUID() };
  }
  decisionCodes() {
    return this.decisionDraft.action === 'release'
      ? [{ value: 'checked_ok', label: 'Проверено, годно' }, { value: 'mistake', label: 'Ошибочный карантин' }, { value: 'other', label: 'Другое' }]
      : [{ value: 'spoilage', label: 'Порча' }, { value: 'expiry', label: 'Просрочка' }, { value: 'breakage', label: 'Бой' },
          { value: 'recall', label: 'Отзыв' }, { value: 'other', label: 'Другое' }];
  }
  resetDecisionCode() {
    this.decisionDraft.reasonCode = this.decisionCodes()[0].value;
  }
  invalidDecision(r: StockRow) {
    const d = this.decisionDraft;
    return !Number.isInteger(d.qty) || d.qty < 1 || d.qty > r.frozen || d.reason.trim().length < 3;
  }
  saveDecision(r: StockRow) {
    if (this.invalidDecision(r)) return;
    const action = this.decisionDraft.action;
    const label = action === 'writeoff' ? 'Потери списаны' : action === 'return' ? 'Возврат в центр оформлен' : 'Карантин снят';
    void this.post('/' + action, { allocationId: r.allocationId, qty: this.decisionDraft.qty,
      reasonCode: this.decisionDraft.reasonCode, reason: this.decisionDraft.reason.trim(), key: this.decisionDraft.key }, label);
  }

  async saveRecall() {
    if (this.busy() || !this.recall.lotId || this.recall.reason.trim().length < 3) return;
    this.busy.set(true); this.error.set(''); this.info.set('');
    try {
      const res = await firstValueFrom(this.http.post<{ id: number; newlyHeldBatches: number[]; newlyHeldLots: number[] }>(this.base + '/recall', {
        seriesLotId: this.recall.lotId, reason: this.recall.reason.trim(), key: crypto.randomUUID(),
      }));
      this.info.set('Серия заморожена: партий ' + res.newlyHeldBatches.length + ', поступлений ' + res.newlyHeldLots.length);
      this.recall = { lotId: null, reason: '' };
      await this.load();
    } catch (e) { this.error.set(httpErr(e)); }
    finally { this.busy.set(false); }
  }

  async startCount() {
    if (this.busy()) return;
    this.busy.set(true); this.error.set(''); this.info.set('');
    try {
      await firstValueFrom(this.http.post(this.base + '/counts', { key: crypto.randomUUID() }));
      this.info.set('Пересчёт начат. Введите фактическое количество');
      await this.load();
    } catch (e) { this.error.set(httpErr(e)); }
    finally { this.busy.set(false); }
  }
  countReady(c: Count) {
    return c.items.every(l => Number.isInteger(Number(l.counted)) && Number(l.counted) >= 0 && l.counted !== null && l.counted !== undefined && String(l.counted) !== '');
  }
  async submitCount(c: Count) {
    if (this.busy() || !this.countReady(c)) return;
    this.busy.set(true); this.error.set(''); this.info.set('');
    try {
      await firstValueFrom(this.http.post(this.base + '/counts/submit', {
        id: c.id, key: crypto.randomUUID(),
        items: c.items.map(l => ({ allocationId: l.allocationId, counted: Number(l.counted) })),
      }));
      this.info.set('Пересчёт отправлен на утверждение');
      await this.load();
    } catch (e) { this.error.set(httpErr(e)); }
    finally { this.busy.set(false); }
  }
  approveReady(c: Count) {
    return (this.approveReason[c.id] ?? '').trim().length >= 3;
  }
  async approveCount(c: Count) {
    const reason = (this.approveReason[c.id] ?? '').trim();
    if (this.busy() || reason.length < 3) return;
    this.busy.set(true); this.error.set(''); this.info.set('');
    try {
      await firstValueFrom(this.http.post(this.base + '/counts/approve', { id: c.id, reason, key: crypto.randomUUID() }));
      this.info.set('Пересчёт утверждён, остаток скорректирован');
      await this.load();
    } catch (e) { this.error.set(httpErr(e)); }
    finally { this.busy.set(false); }
  }

  statusLabel(s: string) {
    return s === 'counting' ? 'считается' : s === 'submitted' ? 'отправлен' : s === 'approved' ? 'утверждён' : s;
  }
  kindLabel(k: string) {
    return ({ hold: 'Карантин', release: 'Снято с карантина', writeoff: 'Списание', return_center: 'Возврат в центр',
      surplus: 'Излишек', shortage: 'Недостача' } as Record<string, string>)[k] ?? k;
  }
  codeLabel(c: string) {
    return ({ spoilage: 'порча', expiry: 'просрочка', breakage: 'бой', recall: 'отзыв', other: 'другое',
      checked_ok: 'проверено', mistake: 'ошибка', count: 'пересчёт' } as Record<string, string>)[c] ?? c;
  }
}
