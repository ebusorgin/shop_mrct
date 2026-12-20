import { ChangeDetectionStrategy, Component, OnInit, computed, inject, signal } from '@angular/core';
import { CommonModule } from '@angular/common';
import { RouterLink } from '@angular/router';
import { ApiService } from '../core/api.service';
import { isPilot } from '../core/environment';
import { Dashboard, Movement } from '../core/models';
import { fmtCost, fmtDateTime, fmtMoney, fmtQty, httpErr, trim } from '../core/format';

@Component({
  selector: 'app-dashboard',
  standalone: true,
  imports: [CommonModule, RouterLink],
  changeDetection: ChangeDetectionStrategy.OnPush,
  template: `
    <h1 class="page-title">Панель производства</h1>
    @if (err()) { <div class="err">{{ err() }}</div> }

    @if (!d() && !err()) { <p class="muted">Загрузка показателей…</p> }

    @if (d(); as data) {
      <!-- ============ БЛОК A. Основные показатели ============ -->
      <div class="kpis">
        <div class="kpi"><div class="v">{{ data.stock.productsInStock }}</div><div class="l">позиций на складе</div></div>
        <div class="kpi"><div class="v">{{ fmtMoney(data.stock.stockValue) }}</div><div class="l">стоимость склада (себестоимость)</div></div>
        <div class="kpi"><div class="v">{{ data.today.todayBatches }}</div><div class="l">списаний по доставке сегодня</div></div>
        <div class="kpi"><div class="v">{{ fmtMoney(data.today.todayCost) }}</div><div class="l">себестоимость списанного сегодня</div></div>
        <div class="kpi"><div class="v">{{ data.monthWaybills.cnt }}</div><div class="l">накладных за месяц · {{ fmtMoney(data.monthWaybills.total) }}</div></div>
      </div>

      <!-- ============ БЛОК B. Быстрые действия ============ -->
      <div class="panel">
        <div class="quick">
          <a class="quick-btn primary" routerLink="/waybills" [queryParams]="{ panel: 'new' }">
            <span class="qi">📥</span><span class="qt">Принять товар<small>входящая накладная</small></span>
          </a>
          <a class="quick-btn" routerLink="/stock" [queryParams]="{ tab: 'journal', type: 'writeoff' }">
            <span class="qi">📉</span><span class="qt">Списать продукты<small>расход и корректировки</small></span>
          </a>
          <a class="quick-btn" routerLink="/waybills" [queryParams]="{ panel: 'smart' }">
            <span class="qi">🤖</span><span class="qt">Умный приход<small>фото или PDF накладной</small></span>
          </a>
        </div>
      </div>

      <!-- ============ БЛОК C. Требует внимания ============ -->
      <div class="panel">
        <h3>Требует внимания</h3>
        @if (calm()) {
          <div class="calm">✓ Всё в порядке, срочных задач нет</div>
        } @else {
          <div class="tiles">
            <a class="tile" [class.critical]="data.lowStock.length" routerLink="/stock" [queryParams]="{ tab: 'items', low: '1' }">
              <div class="t-head"><span class="t-count">{{ data.lowStock.length }}</span><span class="t-title">низкие остатки</span></div>
              <div class="t-sub">ниже минимального запаса · открыть список</div>
            </a>
            <a class="tile" [class.critical]="expiredCount() > 0" routerLink="/stock" [queryParams]="{ tab: 'shelf' }">
              <div class="t-head"><span class="t-count">{{ expiredCount() }}</span><span class="t-title">просрочено партий</span></div>
              <div class="t-sub">В ближайшие 3 дня — {{ data.expiry?.soon ?? soonRows().length }} · неизвестен срок — {{ data.expiry?.unknown ?? 0 }}</div>
            </a>
            @if (data.expiry; as e) {
              <a class="tile" [class.critical]="e.uncovered > 0" routerLink="/stock" [queryParams]="{ tab: 'items', reconcile: e.uncovered ? -1 : null }">
                <div class="t-head"><span class="t-count">{{ e.uncovered }}</span><span class="t-title">позиций для сверки партий</span></div>
                <div class="t-sub">
                  @if (e.uncovered) { Без партий
                    @for (q of e.uncoveredByUnit | keyvalue; track q.key) { {{ fmtQty(q.value,q.key) }} }
                  }
                  @if (e.held || e.unknownCost) { <div>Карантин — {{ e.held }} · без цены — {{ e.unknownCost }}</div> }
                </div>
              </a>
            }
          </div>
        }

        @if (data.lowStock.length || data.nearExpiry.length) {
          <div class="grid2" style="margin-top:14px">
            <div>
              <h3>📉 Заканчивается на складе</h3>
              <table class="tbl stack">
                <tr class="th-row"><th>Позиция</th><th class="num">Остаток</th><th class="num">Минимум</th><th></th></tr>
                @for (r of data.lowStock; track r.name) {
                  <tr>
                    <td>{{ r.name }}</td>
                    <td class="num" data-l="остаток">{{ fmtQty(r.qty, r.unitCode) }}</td>
                    <td class="num muted" data-l="минимум">{{ fmtQty(r.minStock, r.unitCode) }}</td>
                    <td class="no-l"><a class="btn sm" routerLink="/waybills" [queryParams]="{ panel: 'new' }">приход</a></td>
                  </tr>
                } @empty { <tr class="empty"><td colspan="4">Все позиции выше минимальных остатков 👍</td></tr> }
              </table>
              @if (data.lowStock.length > 4) {
                <a class="muted more" routerLink="/stock" [queryParams]="{ tab: 'items', low: '1' }">
                  ещё {{ data.lowStock.length - 4 }} →
                </a>
              }
            </div>

            <div>
              <h3>⏳ Сроки партий</h3>
              <table class="tbl stack">
                <tr class="th-row"><th>Партия</th><th class="num">Остаток</th><th>Приход</th><th>Истекает</th></tr>
                @for (r of soonRows(); track r.lotId ?? (r.productId + r.receiptDate)) {
                  <tr>
                    <td>
                      {{ r.name }}
                      @if (r.lotId) { <span class="badge gray">№{{ r.lotId }}</span> }
                    </td>
                    <td class="num" data-l="остаток">{{ fmtQty(r.qty, r.unitCode) }}</td>
                    <td class="nw muted" data-l="приход">{{ r.receiptDate }}</td>
                    <td data-l="истекает" class="nw">
                      @if (r.status === 'unknown') {
                        срок неизвестен <span class="badge gray">нужно уточнить</span>
                      } @else {
                        {{ r.expiryDate }}
                        @if (r.status==='expired') { <span class="badge red">Срок истёк</span> }
                        @else { <span class="badge amber">{{ r.expiryDays }} дн.</span> }
                      }
                    </td>
                  </tr>
                } @empty { <tr class="empty"><td colspan="4">Партий, истекающих в ближайшие дни, нет 👍</td></tr> }
              </table>
              @if (expiryCount() > soonRows().length) {
                <a class="muted more" routerLink="/stock" [queryParams]="{ tab: 'shelf' }">
                  ещё {{ expiryCount() - soonRows().length }} партий →
                </a>
              }
            </div>
          </div>
        }
      </div>

      <!-- ============ БЛОК C2. Готовая продукция: сроки и карантин ============ -->
      @if (pilot && data.finishedExpiry; as fe) {
        <div class="panel">
          <div class="row" style="align-items:center">
            <h3 style="margin:0">🏭 Готовая продукция</h3>
            <span class="spacer"></span>
            <a class="btn sm" routerLink="/stock" [queryParams]="{ tab: 'finished', status: 'expired' }">Просроченные</a>
            <a class="btn sm" routerLink="/stock" [queryParams]="{ tab: 'finished', status: 'soon' }">Скоро истекают</a>
          </div>
          <div class="tiles" style="margin-top:10px">
            <a class="tile" [class.critical]="fe.expired > 0" routerLink="/stock" [queryParams]="{ tab: 'finished', status: 'expired' }">
              <div class="t-head"><span class="t-count">{{ fe.expired }}</span><span class="t-title">просрочено партий</span></div>
              <div class="t-sub">срок истёк · открыть список</div>
            </a>
            <a class="tile" routerLink="/stock" [queryParams]="{ tab: 'finished', status: 'soon' }">
              <div class="t-head"><span class="t-count">{{ fe.soon }}</span><span class="t-title">скоро истекает</span></div>
              <div class="t-sub">срок выходит в ближайшие дни · открыть список</div>
            </a>
            <a class="tile" routerLink="/stock" [queryParams]="{ tab: 'finished', status: 'quarantine' }">
              <div class="t-head"><span class="t-count">{{ fe.quarantine }}</span><span class="t-title">на карантине</span></div>
              <div class="t-sub">удержано или заморожено · открыть список</div>
            </a>
          </div>
          @if (finishedRows().length) {
            <div style="margin-top:14px">
              <h3>⏳ Сроки готовой продукции</h3>
              <table class="tbl stack">
                <tr class="th-row"><th>Партия</th><th>Продукт</th><th>Годен до</th><th>Статус</th></tr>
                @for (r of finishedRows(); track r.batchId) {
                  <tr>
                    <td class="nw">№{{ r.batchId }}</td>
                    <td>{{ r.name }}</td>
                    <td class="nw" data-l="годен до">{{ r.expiresOn }} <span class="muted">· {{ r.expiryDays }} дн.</span></td>
                    <td data-l="статус">
                      @if (r.expiryStatus === 'expired') { <span class="badge red">просрочена</span> }
                      @else if (r.expiryStatus === 'soon') { <span class="badge amber">скоро {{ r.expiryDays }} дн.</span> }
                      @else { <span class="badge green">годна</span> }
                    </td>
                  </tr>
                }
              </table>
            </div>
          }
        </div>
      }

      <!-- ============ БЛОК D. Последние операции ============ -->
      <div class="grid2">
        <div class="panel">
          <div class="row" style="align-items:center">
            <h3 style="margin:0">🚚 Последние списания по доставке</h3>
          </div>
          <table class="tbl stack">
            <tr class="th-row"><th>Отгрузка / магазин</th><th>Дата</th><th class="num">Себест.</th><th>Статус</th></tr>
            @for (b of data.recentBatches; track b.id) {
              <tr>
                <td>{{ b.cardName }} <span class="muted">· {{ b.portions }} поз.</span></td>
                <td class="nw muted" data-l="дата">{{ b.batchDate }}</td>
                <td class="num" data-l="себест.">{{ fmtMoney(b.costTotal) }}</td>
                <td data-l="статус">
                  @if (b.status === 'posted') { <span class="badge green">проведено</span> }
                  @else { <span class="badge gray">отменена</span> }
                </td>
              </tr>
            } @empty { <tr class="empty"><td colspan="4">Списаний по доставке пока не было</td></tr> }
          </table>
        </div>

        <div class="panel">
          <div class="row" style="align-items:center">
            <h3 style="margin:0">📦 Движения склада</h3>
            <span class="spacer"></span>
            <a class="btn sm" routerLink="/stock" [queryParams]="{ tab: 'journal' }">Журнал движений</a>
          </div>
          <table class="tbl stack">
            <tr class="th-row"><th>Дата</th><th>Продукт</th><th class="num">Δ</th><th>Тип</th></tr>
            @for (m of movements(); track m.id) {
              <tr>
                <td class="nw mono" data-l="дата">{{ fmtWhen(m.created_at) }}</td>
                <td>{{ m.productName }}</td>
                <td class="num" data-l="изменение">{{ m.qty > 0 ? '+' : '' }}{{ fmtQty(m.qty, m.unitCode, true) }}</td>
                <td data-l="тип">
                  @if (m.type === 'receipt') { <span class="badge green">приход</span> }
                  @if (m.type === 'writeoff') { <span class="badge red">расход</span> }
                  @if (m.type === 'adjustment') { <span class="badge amber">корректировка</span> }
                </td>
              </tr>
            } @empty { <tr class="empty"><td colspan="4">Движений пока нет</td></tr> }
          </table>
        </div>
      </div>
    }
  `,
  styles: [`
    .more { display: inline-block; margin-top: 6px; font-size: 12px; text-decoration: underline; }
    .calm { background: var(--green-soft); color: var(--green); border-radius: 8px; padding: 10px 12px; font-weight: 600; }
  `],
})
export class DashboardComponent implements OnInit {
  readonly pilot = isPilot;
  private api = inject(ApiService);
  d = signal<Dashboard | null>(null);
  movements = signal<Movement[]>([]);
  err = signal('');
  fmtMoney = fmtMoney;
  fmtQty = fmtQty;
  fmtCost = fmtCost;
  trim = trim;
  fmtWhen = fmtDateTime;

  expiredCount = computed(() => this.d()?.expiry?.expired ?? (this.d()?.nearExpiry ?? []).filter(r => r.status === 'expired').length);
  soonRows = computed(() => (this.d()?.nearExpiry ?? []).slice(0,4));
  finishedRows = computed(() => (this.d()?.finishedNearExpiry ?? []).slice(0, 4));
  calm = computed(() => {
    const e = this.d()?.expiry;
    return !this.lowCount() && !this.expiryCount() && !e?.uncovered && !e?.held && !e?.unknownCost;
  });
  lowCount = computed(() => this.d()?.lowStock.length ?? 0);
  expiryCount = computed(() => {
    const e = this.d()?.expiry;
    return e ? e.expired + e.soon + e.unknown : this.d()?.nearExpiry.length ?? 0;
  });

  ngOnInit(): void {
    this.api.dashboard$().subscribe({
      next: (v) => this.d.set(v),
      error: (e) => this.err.set(httpErr(e)),
    });
    // последние операции берём из существующего журнала движений (ровно столько, сколько показываем)
    this.api.movements$({ limit: '6' }).subscribe({
      next: (v) => this.movements.set(v),
      error: () => this.movements.set([]),
    });
  }
}
