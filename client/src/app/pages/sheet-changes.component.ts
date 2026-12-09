import { ChangeDetectionStrategy, Component, inject, signal } from '@angular/core';
import { ApiService } from '../core/api.service';
import { PushService } from '../core/push.service';
import { ToastService } from '../core/toast.service';
import { NotificationsResponse, SheetChangesResponse, SheetChangeItem } from '../core/models';
import { httpErr } from '../core/format';

const iso = (d: Date): string => d.toISOString().slice(0, 10);
const today = (): string => iso(new Date());
const daysAgo = (n: number): string => iso(new Date(Date.now() - n * 86400000));

/**
 * История изменений Google-таблицы: каждый синк сравнивает листы и пишет сюда изменённые ячейки.
 * Автор правки в самой Google-таблице через API недоступен — показываем время обнаружения
 * и того, кто запускал синхронизацию.
 */
@Component({
  selector: 'app-sheet-changes',
  standalone: true,
  changeDetection: ChangeDetectionStrategy.OnPush,
  template: `
    <div class="bar">
      <div>
        <h1 class="page-title" style="margin:0">📝 Изменения Google-таблицы</h1>
        <p class="sub" style="margin:4px 0 0">
          При каждом синке листы сравниваются с прошлым состоянием: что, где и когда поменялось.
        </p>
      </div>
      <button type="button" class="btn" (click)="refresh()" [disabled]="loading()">Обновить</button>
    </div>

    @if (notif(); as n) {
      <section class="panel notif" aria-label="Уведомления">
        <div class="notif-head">
          <b>Уведомления</b>
          @if (n.unread > 0) {
            <span class="pill amber">{{ n.unread }} новых</span>
            <button type="button" class="btn sm" (click)="markAll()" [disabled]="marking()">Прочитать все</button>
          } @else {
            <span class="sub">всё прочитано</span>
          }
        </div>
        @for (x of n.items.slice(0, 4); track x.id) {
          <div class="note" [class.unread]="!x.readAt">
            <div class="note-top">
              <span class="dot" [class.on]="!x.readAt"></span>
              <b>{{ x.title }}</b>
              <span class="sub">{{ when(x.createdAt) }}</span>
            </div>
            @if (x.body) { <div class="note-body">{{ x.body }}</div> }
          </div>
        } @empty {
          <p class="sub" style="margin:6px 0 0">Уведомлений пока нет.</p>
        }
      </section>
    }

    <section class="panel push-panel" aria-label="Браузерные уведомления">
      <div class="notif-head">
        <b>Браузерные уведомления</b>
        @if (!push.supported) {
          <span class="sub">этот браузер не поддерживает push</span>
        } @else if (push.subscribed()) {
          <span class="pill ok">включены</span>
        } @else if (push.permission() === 'denied') {
          <span class="pill amber">запрещены в браузере</span>
        } @else {
          <span class="sub">выключены</span>
        }
      </div>
      <p class="sub" style="margin:4px 0 8px">
        При изменениях таблицы приходит системное уведомление со звуком; в открытой вкладке звучит короткий сигнал.
      </p>
      <div class="push-actions">
        @if (push.supported && !push.subscribed()) {
          <button type="button" class="btn sm" (click)="enablePush()" [disabled]="push.busy()">
            Включить уведомления
          </button>
        }
        @if (push.subscribed()) {
          <button type="button" class="btn sm" (click)="testPush()" [disabled]="testing()">Проверить звук</button>
        }
      </div>
    </section>

    <div class="filters">
      <label class="fld">С <input type="date" [value]="from()" (change)="setFrom($event)" /></label>
      <label class="fld">по <input type="date" [value]="to()" (change)="setTo($event)" /></label>
      <label class="fld">Лист
        <select [value]="tab()" (change)="setTab($event)">
          <option value="">все</option>
          @for (t of data()?.tabs ?? []; track t) { <option [value]="t">{{ t }}</option> }
        </select>
      </label>
      <label class="fld grow">Поиск <input type="search" placeholder="позиция, колонка, значение"
        [value]="q()" (input)="setQ($event)" /></label>
    </div>

    @if (loading()) {
      <p class="sub" style="margin:16px 0">Сравниваю сохранённые листы…</p>
    } @else if (err()) {
      <p class="sub" style="margin:16px 0">{{ err() }}</p>
    } @else {
      @if (data(); as d) {
      <div class="table-wrap panel">
        <div class="trow thead">
          <span>Когда</span><span>Лист · доставка</span><span>Позиция</span>
          <span>Колонка</span><span>Было → стало</span><span>Тип</span>
        </div>
        @for (c of d.items; track c.id) {
          <div class="trow">
            <span class="mono">{{ when(c.detectedAt) }}</span>
            <span>{{ c.tabName }}@if (c.deliveryDate) { <small> · {{ c.deliveryDate }}</small> }</span>
            <span class="ellipsis" [title]="c.rowLabel">{{ c.rowLabel }}</span>
            <span class="ellipsis" [title]="c.columnLabel + (c.storeCode ? ' · ' + c.storeCode : '')">{{ c.columnLabel }}</span>
            <span class="ellipsis" [title]="(c.oldValue || 'пусто') + ' → ' + (c.newValue || 'пусто')">
              <b>{{ c.oldValue || 'пусто' }}</b> → <b>{{ c.newValue || 'пусто' }}</b>
            </span>
            <span><em class="kind" [class]="'kind ' + c.changeKind">{{ kindLabel(c) }}</em></span>
          </div>
        } @empty {
          <p class="sub" style="padding:14px">За период изменений нет.</p>
        }
      </div>
      <p class="sub" style="margin:8px 0 0">
        Найдено {{ d.items.length }} из {{ d.total }} · автор правки в Google API недоступен; синхронизацию запускал:
        {{ d.items.length ? (d.items[0].syncLogin || '—') : '—' }}.
      </p>
      }
    }
  `,
  styles: [`
    .bar { display: flex; justify-content: space-between; align-items: flex-start; gap: 12px; flex-wrap: wrap; margin-bottom: 10px; }
    .sub { color: var(--muted); font-size: 12px; line-height: 1.4; }
    .notif { margin-bottom: 12px; padding: 12px 14px; }
    .push-panel { margin-bottom: 12px; padding: 12px 14px; }
    .push-actions { display: flex; gap: 8px; flex-wrap: wrap; }
    .pill.ok { background: #e8f6ee; color: #067647; }
    .notif-head { display: flex; align-items: center; gap: 10px; flex-wrap: wrap; margin-bottom: 6px; }
    .note { border-top: 1px dashed var(--border); padding: 7px 0; }
    .note.unread { background: #fbfdff; }
    .note-top { display: flex; align-items: center; gap: 7px; flex-wrap: wrap; font-size: 12.5px; }
    .note-body { white-space: pre-line; color: var(--muted); font-size: 12px; margin: 3px 0 0 15px; }
    .dot { width: 7px; height: 7px; border-radius: 50%; background: var(--border); }
    .dot.on { background: var(--brand-blue); }
    .filters { display: flex; gap: 10px; align-items: flex-end; flex-wrap: wrap; margin: 10px 0 12px; }
    .fld { display: flex; flex-direction: column; gap: 3px; font-size: 11px; color: var(--muted); }
    .fld input, .fld select { font: inherit; font-size: 12.5px; padding: 5px 7px; border: 1px solid var(--border); border-radius: 7px; background: var(--panel); color: var(--text); }
    .fld.grow { flex: 1 1 180px; }
    .table-wrap { padding: 0; overflow-x: auto; }
    .trow { display: grid; grid-template-columns: 130px 140px minmax(150px, 1.3fr) minmax(110px, .8fr) minmax(160px, 1.2fr) 96px;
      gap: 8px; align-items: center; padding: 7px 12px; border-bottom: 1px solid var(--border); font-size: 12.5px; min-width: 860px; }
    .thead { background: #f6f8fb; color: var(--muted); font-size: 10.5px; text-transform: uppercase; letter-spacing: .03em; }
    .mono { font-variant-numeric: tabular-nums; }
    .ellipsis { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
    .ellipsis small { color: var(--muted); }
    .kind { font-style: normal; font-size: 10.5px; padding: 1px 7px; border-radius: 999px; background: #eef1f5; color: var(--muted); white-space: nowrap; }
    .kind.qty { background: #e8f6ee; color: #067647; }
    .kind.name { background: #eef2ff; color: #4f46e5; }
    .kind.tab_added { background: #e8f6ee; color: #067647; }
    .kind.tab_removed { background: #fef3f2; color: #b42318; }
  `],
})
export class SheetChangesComponent {
  private readonly api = inject(ApiService);
  readonly push = inject(PushService);
  private readonly toast = inject(ToastService);

  readonly from = signal(daysAgo(30));
  readonly to = signal(today());
  readonly q = signal('');
  readonly tab = signal('');
  readonly data = signal<SheetChangesResponse | null>(null);
  readonly notif = signal<NotificationsResponse | null>(null);
  readonly loading = signal(true);
  readonly err = signal('');
  readonly marking = signal(false);
  readonly testing = signal(false);

  constructor() {
    this.load();
  }

  private load(): void {
    this.loading.set(true);
    this.err.set('');
    this.api.sheetChanges$({ from: this.from(), to: this.to(), q: this.q().trim(), tab: this.tab() }).subscribe({
      next: (d) => {
        this.data.set(d);
        this.loading.set(false);
      },
      error: (e) => {
        this.loading.set(false);
        this.err.set(`Не удалось загрузить историю: ${httpErr(e)}`);
      },
    });
    this.api.notifications$().subscribe({
      next: (n) => this.notif.set(n),
      error: () => undefined,
    });
  }

  refresh(): void {
    this.load();
  }

  markAll(): void {
    this.marking.set(true);
    this.api.readNotifications$({ all: true }).subscribe({
      next: () => {
        this.marking.set(false);
        this.load();
      },
      error: () => this.marking.set(false),
    });
  }

  async enablePush(): Promise<void> {
    const result = await this.push.enable();
    if (result === 'ok') {
      this.toast.show('Уведомления включены: будет звук и всплывающее окно', 'ok', 4000);
    } else if (result === 'denied') {
      this.toast.show('Браузер запретил уведомления — разрешите их в настройках сайта', 'warn', 5000);
    } else if (result === 'unsupported') {
      this.toast.show('Этот браузер не поддерживает push-уведомления', 'warn', 4500);
    } else {
      this.toast.show('Не удалось включить уведомления', 'err', 4000);
    }
  }

  testPush(): void {
    this.testing.set(true);
    this.push.test().then(
      (sent) => {
        this.testing.set(false);
        this.toast.show(
          sent ? 'Проверочное уведомление отправлено — должен быть звук' : 'Подписка не найдена: включите уведомления заново',
          sent ? 'ok' : 'warn',
          4500
        );
      },
      () => {
        this.testing.set(false);
        this.toast.show('Не удалось отправить проверочное уведомление', 'err', 4000);
      }
    );
  }

  setFrom(e: Event): void {
    this.from.set((e.target as HTMLInputElement).value);
    this.load();
  }

  setTo(e: Event): void {
    this.to.set((e.target as HTMLInputElement).value);
    this.load();
  }

  setQ(e: Event): void {
    this.q.set((e.target as HTMLInputElement).value);
    this.load();
  }

  setTab(e: Event): void {
    this.tab.set((e.target as HTMLSelectElement).value);
    this.load();
  }

  kindLabel(c: SheetChangeItem): string {
    switch (c.changeKind) {
      case 'qty': return 'количество';
      case 'name': return 'название';
      case 'tab_added': return 'лист добавлен';
      case 'tab_removed': return 'лист удалён';
      default: return 'ячейка';
    }
  }

  when(isoValue: string): string {
    const d = new Date(isoValue);
    if (Number.isNaN(d.getTime())) return isoValue;
    const p = (n: number) => String(n).padStart(2, '0');
    return `${p(d.getDate())}.${p(d.getMonth() + 1)} ${p(d.getHours())}:${p(d.getMinutes())}`;
  }
}
