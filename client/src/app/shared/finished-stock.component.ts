import { ChangeDetectionStrategy, Component, DestroyRef, OnInit, computed, inject, signal } from '@angular/core';
import { HttpClient } from '@angular/common/http';
import { FormsModule } from '@angular/forms';
import { ActivatedRoute, RouterLink } from '@angular/router';
import { takeUntilDestroyed } from '@angular/core/rxjs-interop';
import { firstValueFrom } from 'rxjs';
import { AuthService } from '../core/auth.service';
import { fmtCost, fmtDateTime, fmtMoney, fmtQty, httpErr, trim } from '../core/format';
import {
  CentralCount,
  FinishedMovement,
  FinishedNotifyResult,
  FinishedReport,
  FinishedReportLoss,
  FinishedStockCard,
  FinishedStockResponse,
  FinishedStockRow,
  FinishedStockTotals,
} from '../core/models';

type FinishedView = 'stock' | 'journal' | 'counts' | 'report';

/**
 * Реестр склада готовой продукции: партии, сроки годности, остатки по центру,
 * в пути и в магазинах, карточка партии с остатками по накладным, журнал движений
 * и слепой пересчёт центрального склада.
 */
@Component({
  selector: 'app-finished-stock',
  standalone: true,
  imports: [FormsModule, RouterLink],
  changeDetection: ChangeDetectionStrategy.OnPush,
  template: `
    <div class="bar finished-head">
      <h2>🏭 Готовая продукция</h2>
      @if (totals(); as t) {
        <span class="muted finished-meta">партий {{ t.batches }} · сегодня {{ today() }} · скоро = {{ warningDays() }} дн.</span>
      }
      <span class="spacer"></span>
      <button type="button" class="btn sm" [disabled]="anyBusy()" (click)="refresh()">⟳ Обновить</button>
    </div>

    @if (error()) { <p class="err" role="alert">{{ error() }}</p> }
    @if (info()) { <p class="status" role="status">{{ info() }}</p> }

    <div class="finished-views" role="tablist" aria-label="Раздел склада готовой продукции">
      <button type="button" class="btn sm" [class.on]="view() === 'stock'"
              [attr.aria-pressed]="view() === 'stock'" (click)="switchView('stock')">Партии</button>
      <button type="button" class="btn sm" [class.on]="view() === 'journal'"
              [attr.aria-pressed]="view() === 'journal'" (click)="switchView('journal')">Журнал движений</button>
      <button type="button" class="btn sm" [class.on]="view() === 'counts'"
              [attr.aria-pressed]="view() === 'counts'" (click)="switchView('counts')">Пересчёт центра</button>
      <button type="button" class="btn sm" [class.on]="view() === 'report'"
              [attr.aria-pressed]="view() === 'report'" (click)="switchView('report')">Отчёт</button>
    </div>

    @if (view() === 'stock') {
      <div class="finished-filters">
        <label class="f">Статус
          <select [(ngModel)]="status" (ngModelChange)="load()">
            <option value="all">все</option>
            <option value="expired">просроченные</option>
            <option value="soon">скоро истекают</option>
            <option value="ok">годные</option>
            <option value="quarantine">карантин</option>
          </select>
        </label>
        <label class="f">Поиск
          <input type="search" [(ngModel)]="q" placeholder="Название или партия" (keyup.enter)="load()" (change)="load()">
        </label>
        <label class="f">Магазин, ID
          <input type="number" min="1" [(ngModel)]="storeId" (keyup.enter)="load()" (change)="load()">
        </label>
        <label class="f">Фасовка, ID
          <input type="number" min="1" [(ngModel)]="skuId" (keyup.enter)="load()" (change)="load()">
        </label>
        <label class="f">Годен с
          <input type="date" [(ngModel)]="expiresFrom" (change)="load()">
        </label>
        <label class="f">Годен по
          <input type="date" [(ngModel)]="expiresTo" (change)="load()">
        </label>
        <div class="finished-filter-actions">
          <button type="button" class="btn" [disabled]="busy()" (click)="load()">Найти</button>
          <button type="button" class="btn" [disabled]="busy()" (click)="reset()">Сбросить</button>
        </div>
      </div>

      @if (totals(); as t) {
        <div class="kpis finished-totals">
          <div class="kpi" [class.kpi-red]="t.expired > 0">
            <div class="v">{{ t.expired }}</div><div class="l">просрочено</div>
          </div>
          <div class="kpi" [class.kpi-amber]="t.soon > 0">
            <div class="v">{{ t.soon }}</div><div class="l">истекает (скоро)</div>
          </div>
          <div class="kpi" [class.kpi-amber]="t.quarantine > 0">
            <div class="v">{{ t.quarantine }}</div><div class="l">карантин</div>
          </div>
          <div class="kpi">
            <div class="v">{{ trim(t.centralAvailable) }}</div><div class="l">доступно центру, уп.</div>
          </div>
          <div class="kpi">
            <div class="v">{{ trim(t.transit) }}</div><div class="l">в пути</div>
          </div>
          <div class="kpi">
            <div class="v">{{ trim(t.storeAvailable) }}</div><div class="l">доступно магазинам</div>
          </div>
        </div>
        @if (preparations().length) {
          <p class="muted finished-preparations">Доступно заготовок в центре
            @for (p of preparations(); track p.unit) { <b> · {{ trim(p.qty) }} {{ p.unit }}</b> }
          </p>
        }
        @if (t.batches > rows().length) {
          <p class="muted">Показано {{ rows().length }} из {{ t.batches }} партий. Для остальных уточните фильтр.</p>
        }
      }

      @if (busy()) { <p class="muted" role="status">Загрузка…</p> }

      @if (rows().length === 0 && !busy() && !error()) {
        <p class="muted">Партий готовой продукции нет</p>
      }

      @if (rows().length > 0) {
        <div class="finished-table-wrap">
          <table class="tbl stack finished-table">
            <thead>
              <tr class="th-row">
                <th>Партия</th>
                <th>Продукт</th>
                <th>Источник</th>
                <th>Выпущена</th>
                <th>Годен до</th>
                <th class="num">Центр: ост. / рез. / дост.</th>
                <th class="num">В пути</th>
                <th class="num">Магазины: физ. / карантин / дост.</th>
                <th>Статус</th>
                <th>Действия</th>
              </tr>
            </thead>
            <tbody>
              @for (r of rows(); track r.batchId) {
                <tr class="finished-row">
                  <td data-l="партия" class="nw">
                    <b>№{{ r.batchId }}</b>
                    <div><small class="muted">заказ №{{ r.orderId }}</small></div>
                  </td>
                  <td data-l="продукт">
                    <b>{{ r.name }}</b>
                    <div><small class="muted">{{ kindLabel(r) }} @if (r.skuId) { · №{{ r.skuId }} }</small></div>
                    <div><small class="muted">{{ fmtMoney(r.cost) }} · {{ fmtCost(r.unitCost, stockUnit(r)) }}</small></div>
                  </td>
                  <td data-l="источник">{{ r.originStore }}</td>
                  <td data-l="выпущена" class="nw">{{ r.producedOn }}</td>
                  <td data-l="годен до" class="nw">
                    {{ r.expiresOn }}
                    <div><small class="muted" [class.red]="r.expiryStatus === 'expired'">{{ r.expiryDays }} дн.</small></div>
                  </td>
                  <td data-l="центр: ост./рез./дост." class="num">
                    {{ trim(r.remaining) }} / {{ trim(r.reserved) }} / {{ trim(r.centralAvailable) }} {{ stockUnit(r) }}
                    @if (r.centralFrozen > 0) {
                      <div><small class="muted">Карантин центра: {{ trim(r.centralFrozen) }}</small></div>
                    }
                    @if (r.returnedToCenter > 0) {
                      <div><small class="muted">Возвращено в карантин центра: {{ trim(r.returnedToCenter) }} уп.</small></div>
                    }
                    @if (r.centralWrittenOff > 0) {
                      <div><small class="muted">Списано в центре: {{ trim(r.centralWrittenOff) }}</small></div>
                    }
                    @if (r.centralAdjusted !== 0) {
                      <div><small class="muted">Корректировка: {{ trim(r.centralAdjusted) }}</small></div>
                    }
                  </td>
                  <td data-l="в пути" class="num">{{ trim(r.transit) }}</td>
                  <td data-l="магазины: физ./карантин/дост." class="num">
                    {{ trim(r.storeOnHand) }} / {{ trim(r.storeFrozen) }} / {{ trim(r.storeAvailable) }}
                    @if (r.storeQuarantined + r.storeUnresolved > 0) {
                      <div><small class="muted">на разборе {{ trim(r.storeQuarantined + r.storeUnresolved) }}</small></div>
                    }
                    @if (r.storeWrittenOff > 0) {
                      <div><small class="muted">Списано в магазинах: {{ trim(r.storeWrittenOff) }} уп.</small></div>
                    }
                  </td>
                  <td data-l="статус">
                    @if (r.expiryStatus === 'expired') {
                      <span class="badge red">просрочена</span>
                    } @else if (r.expiryStatus === 'soon') {
                      <span class="badge amber">скоро {{ r.expiryDays }} дн.</span>
                    }
                    @if (isQuarantine(r)) { <span class="badge amber">карантин</span> }
                    @if (r.expiryStatus === 'ok' && !isQuarantine(r)) { <span class="badge green">годна</span> }
                  </td>
                  <td class="no-l finished-actions-cell">
                    <div class="finished-actions">
                      <button type="button" class="btn sm" [attr.aria-expanded]="openId() === r.batchId"
                              (click)="openCard(r)">Карточка</button>
                      <a class="btn sm" routerLink="/production" [queryParams]="{ batchId: r.batchId }">Происхождение</a>
                      @if (holdLimit(r) > 0) {
                        <button type="button" class="btn sm" [disabled]="busy()" (click)="openHold(r)">В карантин</button>
                      }
                      @if (auth.isAdmin() && r.centralFrozen > 0) {
                        <button type="button" class="btn sm" [disabled]="busy()" (click)="openDecision(r)">Решение по карантину</button>
                      }
                      @if (!auth.isAdmin() && r.centralFrozen > 0) {
                        <small class="muted">Карантин центра: {{ trim(r.centralFrozen) }} {{ stockUnit(r) }}. Решение принимает администратор</small>
                      }
                    </div>
                  </td>
                </tr>
                @if (activeHold === r.batchId) {
                  <tr class="finished-action-row">
                    <td colspan="10" class="wide finished-action-cell">
                      <div class="finished-action-form">
                        <fieldset [disabled]="busy()">
                          <div class="finished-action-fields">
                            <label class="f">Количество, {{ stockUnit(r) }}
                              <input type="number" [min]="r.kind === 'prep' ? 0 : 1"
                                     [step]="r.kind === 'prep' ? 'any' : 1"
                                     [max]="holdLimit(r)" [(ngModel)]="holdDraft.qty">
                            </label>
                            <label class="f">Основание
                              <select [(ngModel)]="holdDraft.reasonCode">
                                <option value="spoilage">Порча</option>
                                <option value="expiry">Просрочка</option>
                                <option value="breakage">Бой</option>
                                <option value="recall">Отзыв</option>
                                <option value="other">Другое</option>
                              </select>
                            </label>
                            <label class="f grow">Причина
                              <input type="text" maxlength="500" [(ngModel)]="holdDraft.reason" placeholder="Не короче 3 символов">
                            </label>
                          </div>
                          <div class="bar finished-action-buttons">
                            <button type="button" class="btn primary sm" [disabled]="busy() || invalidHold(r)"
                                    (click)="saveHold(r)">Заморозить</button>
                            <button type="button" class="btn sm" [disabled]="busy()" (click)="closeHold()">Отмена</button>
                          </div>
                        </fieldset>
                      </div>
                    </td>
                  </tr>
                }
                @if (activeDecision === r.batchId) {
                  <tr class="finished-action-row">
                    <td colspan="10" class="wide finished-action-cell">
                      <div class="finished-action-form">
                        <fieldset [disabled]="busy()">
                          <div class="finished-action-fields">
                            <label class="f">Решение
                              <select [(ngModel)]="decisionDraft.action" (ngModelChange)="resetDecisionCode()">
                                <option value="writeoff">Списать</option>
                                <option value="release">Снять с карантина</option>
                              </select>
                            </label>
                            <label class="f">Количество, {{ stockUnit(r) }}
                              <input type="number" [min]="r.kind === 'prep' ? 0 : 1"
                                     [step]="r.kind === 'prep' ? 'any' : 1"
                                     [max]="r.centralFrozen" [(ngModel)]="decisionDraft.qty">
                            </label>
                            <label class="f">Основание
                              <select [(ngModel)]="decisionDraft.reasonCode">
                                @for (c of decisionCodes(); track c.value) {
                                  <option [value]="c.value">{{ c.label }}</option>
                                }
                              </select>
                            </label>
                            <label class="f grow">Причина
                              <input type="text" maxlength="500" [(ngModel)]="decisionDraft.reason" placeholder="Не короче 3 символов">
                            </label>
                          </div>
                          <div class="bar finished-action-buttons">
                            <button type="button" class="btn primary sm" [disabled]="busy() || invalidDecision(r)"
                                    (click)="saveDecision(r)">Подтвердить решение</button>
                            <button type="button" class="btn sm" [disabled]="busy()" (click)="closeDecision()">Отмена</button>
                          </div>
                        </fieldset>
                      </div>
                    </td>
                  </tr>
                }
                @if (openId() === r.batchId) {
                  <tr class="finished-card-row">
                    <td colspan="10" class="wide finished-card-cell">
                      <section class="finished-card" [attr.aria-label]="'Карточка партии №' + r.batchId">
                        @if (cardBusy()) {
                          <p class="muted" role="status">Загрузка карточки…</p>
                        } @else {
                          @if (card(); as c) {
                            <div class="bar finished-card-head">
                              <h3>Партия №{{ c.batch.batchId }} · {{ c.batch.name }}</h3>
                              @if (c.batch.expiryStatus === 'expired') {
                                <span class="badge red">просрочена</span>
                              } @else if (c.batch.expiryStatus === 'soon') {
                                <span class="badge amber">скоро {{ c.batch.expiryDays }} дн.</span>
                              }
                              @if (isQuarantine(c.batch)) { <span class="badge amber">карантин</span> }
                              <span class="spacer"></span>
                              <a class="btn sm" routerLink="/production" [queryParams]="{ batchId: c.batch.batchId }">Происхождение</a>
                              <button type="button" class="btn sm" (click)="hideCard()">Скрыть</button>
                            </div>
                            <div class="finished-card-meta">
                              <span>Вид: <b>{{ kindLabel(c.batch) }}</b></span>
                              <span>Единица учёта: <b>{{ stockUnit(c.batch) }}</b></span>
                              <span>Склад-источник: <b>{{ c.batch.originStore }}</b></span>
                              <span>Произведена: <b>{{ c.batch.producedOn }}</b></span>
                              <span>Годна до: <b>{{ c.batch.expiresOn }}</b> ({{ c.batch.expiryDays }} дн.)</span>
                              <span>Выпущено: <b>{{ trim(c.batch.qty) }}</b></span>
                              <span>Остаток: <b>{{ trim(c.batch.remaining) }}</b></span>
                              <span>Резерв: <b>{{ trim(c.batch.reserved) }}</b></span>
                              <span>Доступно центру: <b>{{ trim(c.batch.centralAvailable) }}</b></span>
                              <span>Карантин центра: <b>{{ trim(c.batch.centralFrozen) }}</b></span>
                              @if (c.batch.returnedToCenter) {
                                <span>Возвращено в карантин центра: <b>{{ trim(c.batch.returnedToCenter) }} уп.</b></span>
                              }
                              <span>Списано в центре: <b>{{ trim(c.batch.centralWrittenOff) }}</b></span>
                              <span>Корректировка: <b>{{ trim(c.batch.centralAdjusted) }}</b></span>
                              <span>В пути: <b>{{ trim(c.batch.transit) }}</b></span>
                              <span>В магазинах: <b>{{ trim(c.batch.storeOnHand) }}</b></span>
                              <span>Карантин магазинов: <b>{{ trim(c.batch.storeFrozen) }}</b></span>
                              <span>Доступно магазинам: <b>{{ trim(c.batch.storeAvailable) }}</b></span>
                              <span>Себестоимость: <b>{{ fmtMoney(c.batch.cost) }}</b> ({{ fmtCost(c.batch.unitCost, stockUnit(c.batch)) }})</span>
                            </div>
                            @if (c.locations.length) {
                              <div class="finished-locations-wrap">
                                <table class="tbl stack finished-locations">
                                  <thead>
                                    <tr class="th-row">
                                      <th>Магазин</th>
                                      <th>Доставка</th>
                                      <th>Накладная</th>
                                      <th class="num">В пути</th>
                                      <th class="num">Принято</th>
                                      <th class="num">На складе</th>
                                      <th class="num">Карантин</th>
                                      <th class="num">Доступно</th>
                                      <th class="num">Списано</th>
                                      <th class="num">Возврат в центр</th>
                                      <th class="num">Корректировка</th>
                                      <th>Расхождения</th>
                                    </tr>
                                  </thead>
                                  <tbody>
                                    @for (l of c.locations; track l.allocationId) {
                                      <tr class="finished-location">
                                        <td data-l="магазин">
                                          <b>{{ l.store }}</b>
                                          @if (l.blocked) { <span class="badge red">заблокирована</span> }
                                        </td>
                                        <td data-l="доставка" class="nw">{{ l.deliveryDate }}</td>
                                        <td data-l="накладная" class="nw">№{{ l.number }}</td>
                                        <td data-l="в пути" class="num">{{ trim(l.inTransit) }}</td>
                                        <td data-l="принято" class="num">{{ trim(l.accepted) }}</td>
                                        <td data-l="на складе" class="num">{{ trim(l.onHand) }}</td>
                                        <td data-l="карантин" class="num">{{ trim(l.frozen) }}</td>
                                        <td data-l="доступно" class="num">{{ trim(l.available) }}</td>
                                        <td data-l="списано" class="num">{{ trim(l.writtenOff) }}</td>
                                        <td data-l="возврат в центр" class="num">{{ trim(l.returnedCenter) }}</td>
                                        <td data-l="корректировка" class="num">{{ trim(l.adjusted) }}</td>
                                        <td data-l="расхождения">
                                          @if (l.shortage > 0) { <span class="badge red">недостача {{ trim(l.shortage) }}</span> }
                                          @if (l.unresolved > 0) { <span class="badge amber">на разборе {{ trim(l.unresolved) }}</span> }
                                          @if (l.quarantined > 0) { <span class="badge amber">карантин {{ trim(l.quarantined) }}</span> }
                                          @if (l.returned > 0) { <span class="badge gray">возврат {{ trim(l.returned) }}</span> }
                                          @if (!l.shortage && !l.unresolved && !l.quarantined && !l.returned) {
                                            <span class="muted">—</span>
                                          }
                                        </td>
                                      </tr>
                                    }
                                  </tbody>
                                </table>
                              </div>
                            } @else {
                              <p class="muted">В магазинах пока нет движений</p>
                            }
                            <div class="finished-movements-card">
                              <h4>Движения партии</h4>
                              @if (c.movements.length) {
                                <div class="finished-movements-wrap">
                                  <table class="tbl stack finished-card-movements">
                                    <thead>
                                      <tr class="th-row">
                                        <th>Дата</th>
                                        <th>Операция</th>
                                        <th class="num">Количество</th>
                                        <th>Место</th>
                                        <th>Основание</th>
                                        <th>Пользователь</th>
                                      </tr>
                                    </thead>
                                    <tbody>
                                      @for (m of c.movements; track m.id) {
                                        <tr class="finished-card-movement">
                                          <td data-l="дата/время" class="nw">{{ fmtDateTime(m.createdAt) }}</td>
                                          <td data-l="операция">{{ movementLabel(m.kind) }}</td>
                                          <td data-l="количество" class="num">{{ trim(m.qty) }} {{ stockUnit(m) }}</td>
                                          <td data-l="место">{{ locationLabel(m.location, m.store) }}</td>
                                          <td data-l="основание/причина">{{ movementReason(m) }}</td>
                                          <td data-l="пользователь">{{ actorLabel(m) }}</td>
                                        </tr>
                                      }
                                    </tbody>
                                  </table>
                                </div>
                              } @else {
                                <p class="muted">Движений пока нет</p>
                              }
                            </div>
                          }
                        }
                      </section>
                    </td>
                  </tr>
                }
              }
            </tbody>
          </table>
        </div>
      }
    }

    @if (view() === 'journal') {
      <section class="finished-journal">
        <div class="finished-filters">
          <label class="f">Операция
            <select [(ngModel)]="journalKind">
              <option value="">все</option>
              @for (k of movementKinds; track k.value) {
                <option [value]="k.value">{{ k.label }}</option>
              }
            </select>
          </label>
          <label class="f">Поиск
            <input type="search" [(ngModel)]="journalQ" placeholder="Партия или название" (keyup.enter)="loadMovements()">
          </label>
          <label class="f">Партия, ID
            <input type="number" min="1" [(ngModel)]="journalBatch" (keyup.enter)="loadMovements()">
          </label>
          <label class="f">Магазин, ID
            <input type="number" min="1" [(ngModel)]="journalStore" (keyup.enter)="loadMovements()">
          </label>
          <label class="f">Место
            <select [(ngModel)]="journalLocation">
              <option value="">все</option>
              <option value="central">Центр</option>
              <option value="transit">В пути</option>
              <option value="store">Магазин</option>
            </select>
          </label>
          <label class="f">С
            <input type="date" [(ngModel)]="journalFrom">
          </label>
          <label class="f">По
            <input type="date" [(ngModel)]="journalTo">
          </label>
          <div class="finished-filter-actions">
            <button type="button" class="btn" [disabled]="journalBusy()" (click)="loadMovements()">Найти</button>
            <button type="button" class="btn" [disabled]="journalBusy()" (click)="resetJournal()">Сбросить</button>
          </div>
        </div>

        @if (journalBusy()) { <p class="muted" role="status">Загрузка…</p> }

        @if (movements().length === 0 && !journalBusy() && !error()) {
          <p class="muted">Движений пока нет</p>
        }

        @if (movements().length > 0) {
          <div class="finished-table-wrap">
            <table class="tbl stack finished-journal-table">
              <thead>
                <tr class="th-row">
                  <th>Дата / время</th>
                  <th>Партия / продукт</th>
                  <th>Операция</th>
                  <th class="num">Количество</th>
                  <th>Место</th>
                  <th>Основание / причина</th>
                  <th>Пользователь</th>
                </tr>
              </thead>
              <tbody>
                @for (m of movements(); track m.id) {
                  <tr class="finished-movement-row">
                    <td data-l="дата/время" class="nw">{{ fmtDateTime(m.createdAt) }}</td>
                    <td data-l="партия / продукт"><b>№{{ m.batchId }}</b> · {{ m.batchName }}</td>
                    <td data-l="операция">{{ movementLabel(m.kind) }}</td>
                    <td data-l="количество" class="num">{{ trim(m.qty) }} {{ stockUnit(m) }}</td>
                    <td data-l="место">{{ locationLabel(m.location, m.store) }}</td>
                    <td data-l="основание/причина">{{ movementReason(m) }}</td>
                    <td data-l="пользователь">{{ actorLabel(m) }}</td>
                  </tr>
                }
              </tbody>
            </table>
          </div>
        }
      </section>
    }

    @if (view() === 'counts') {
      <section class="finished-counts">
        <div class="bar finished-counts-head">
          <button type="button" class="btn primary" [disabled]="countsBusy()" (click)="startCount()">Начать пересчёт центра</button>
          <span class="muted">Количество вводится по факту, ожидаемое скрыто до утверждения</span>
        </div>

        @if (countsBusy()) { <p class="muted" role="status">Загрузка…</p> }

        @if (counts().length === 0 && !countsBusy() && !error()) {
          <p class="muted">Пересчётов ещё не было</p>
        }

        @for (cnt of counts(); track cnt.id) {
          <article class="panel central-count">
            <div class="muted central-count-head">Пересчёт №{{ cnt.id }} · {{ fmtDateTime(cnt.startedAt) }} · {{ countStatusLabel(cnt.status) }}</div>
            @if (cnt.reason) { <p class="muted">Основание: {{ cnt.reason }}</p> }
            @if (cnt.approvedAt) { <p class="muted">Утверждён: {{ fmtDateTime(cnt.approvedAt) }}</p> }

            @for (line of cnt.items; track line.batchId) {
              <div class="central-count-line">
                <div class="central-count-name">
                  <b>{{ line.name }}</b>
                  <small class="muted">партия №{{ line.batchId }} · {{ line.kind === 'prep' ? 'заготовка' : 'фасовка' }} · до {{ line.expiresOn }} · {{ stockUnit(line) }}</small>
                </div>
                <div class="central-count-values">
                  @if (cnt.status === 'counting') {
                    <label class="f">Факт, {{ stockUnit(line) }}
                      <input type="number" min="0" [step]="line.kind === 'prep' ? 'any' : 1"
                             [disabled]="countsBusy()" [(ngModel)]="line.counted">
                    </label>
                  }
                  @if (line.expected !== undefined && line.expected !== null) {
                    <span>Ожидалось: <b>{{ trim(line.expected) }}</b></span>
                  }
                  @if (line.reserved !== undefined && line.reserved !== null) {
                    <span>Резерв: <b>{{ trim(line.reserved) }}</b></span>
                  }
                  @if (line.frozen !== undefined && line.frozen !== null) {
                    <span>Карантин: <b>{{ trim(line.frozen) }}</b></span>
                  }
                  @if (cnt.status !== 'counting' && line.counted !== undefined && line.counted !== null) {
                    <span>Факт: <b>{{ trim(line.counted) }}</b></span>
                  }
                  @if (line.delta !== undefined && line.delta !== null) {
                    <span>Отклонение: <b [class.red]="line.delta < 0">{{ line.delta > 0 ? '+' : '' }}{{ trim(line.delta) }}</b></span>
                  }
                </div>
              </div>
            }

            @if (cnt.status === 'counting') {
              <div class="bar central-count-actions">
                <button type="button" class="btn primary" [disabled]="countsBusy() || !countReady(cnt)"
                        (click)="submitCount(cnt)">Отправить пересчёт</button>
              </div>
            } @else if (cnt.status === 'submitted') {
              @if (auth.isAdmin()) {
                <div class="bar central-count-actions">
                  <input type="text" maxlength="500" placeholder="Основание утверждения" [(ngModel)]="approveReason[cnt.id]">
                  <button type="button" class="btn primary" [disabled]="countsBusy() || !approveReady(cnt)"
                          (click)="approveCount(cnt)">Утвердить пересчёт</button>
                </div>
              } @else {
                <p class="muted">Ожидает утверждения администратора</p>
              }
            }
          </article>
        }
      </section>
    }

    @if (view() === 'report') {
      <section class="finished-report">
        <div class="bar finished-report-head">
          <div class="finished-report-range">
            <label class="f">С даты
              <input type="date" [(ngModel)]="reportFrom" [disabled]="reportBusy()" aria-label="С даты">
            </label>
            <label class="f">По дату
              <input type="date" [(ngModel)]="reportTo" [disabled]="reportBusy()" aria-label="По дату">
            </label>
            <div class="finished-filter-actions">
              <button type="button" class="btn" [disabled]="reportBusy()" (click)="loadReport()">Показать</button>
              <button type="button" class="btn" [disabled]="reportBusy()" (click)="resetReport()">Сбросить</button>
            </div>
          </div>
          <span class="spacer"></span>
          <button type="button" class="btn" [disabled]="notifyBusy() || reportBusy()" (click)="notifyExpired()">Проверить сроки</button>
        </div>

        @if (reportBusy()) { <p class="muted" role="status">Загрузка отчёта…</p> }

        @if (report(); as r) {
          <p class="muted finished-report-note">
            Период: {{ r.from }} — {{ r.to }} · сегодня {{ r.today }}
          </p>
          <div class="kpis finished-report-totals">
            <div class="kpi" [class.kpi-red]="r.summary.expired > 0">
              <div class="v">{{ r.summary.expired }}</div><div class="l">просрочено</div>
            </div>
            <div class="kpi" [class.kpi-amber]="r.summary.soon > 0">
              <div class="v">{{ r.summary.soon }}</div><div class="l">скоро истекают</div>
            </div>
            <div class="kpi" [class.kpi-amber]="r.summary.quarantine > 0">
              <div class="v">{{ r.summary.quarantine }}</div><div class="l">карантин</div>
            </div>
            <div class="kpi">
              <div class="v">{{ r.summary.movements }}</div><div class="l">движений за период</div>
            </div>
            <div class="kpi" [class.kpi-red]="r.summary.losses > 0">
              <div class="v">{{ r.summary.losses }}</div><div class="l">потерь за период</div>
            </div>
          </div>
          <p class="muted finished-report-rules">
            Окно предупреждения: {{ r.settings.warningDays }} дн. · Мин. срок при отгрузке: {{ r.settings.minShelfDaysOnShip }} дн. · «Годен до» включительно: {{ r.settings.expiryDateInclusive ? 'да' : 'нет' }}
          </p>

          <section class="finished-report-expiring">
            <h3>Истекающие и просроченные партии</h3>
            @if (r.expiring.length === 0) {
              <p class="muted">Нет партий с истекающим сроком</p>
            } @else {
              <div class="finished-table-wrap">
                <table class="tbl stack finished-report-table">
                  <thead>
                    <tr class="th-row">
                      <th>Партия</th>
                      <th>Продукт</th>
                      <th>Годен до / дни</th>
                      <th>Статус</th>
                      <th class="num">Центр: ост. / дост.</th>
                      <th class="num">Магазины: физ. / дост.</th>
                    </tr>
                  </thead>
                  <tbody>
                    @for (e of r.expiring; track e.batchId) {
                      <tr class="finished-report-expiring-row">
                        <td data-l="партия" class="nw"><b>№{{ e.batchId }}</b></td>
                        <td data-l="продукт">
                          <b>{{ e.name }}</b>
                          <div><small class="muted">{{ kindLabel(e) }} · {{ stockUnit(e) }}</small></div>
                        </td>
                        <td data-l="годен до / дни" class="nw">
                          {{ e.expiresOn }}
                          <div><small class="muted" [class.red]="e.expiryStatus === 'expired'">{{ e.expiryDays }} дн.</small></div>
                        </td>
                        <td data-l="статус">
                          @if (e.expiryStatus === 'expired') { <span class="badge red">просрочена</span> }
                          @else if (e.expiryStatus === 'soon') { <span class="badge amber">скоро {{ e.expiryDays }} дн.</span> }
                          @else { <span class="badge green">годна</span> }
                          @if (isQuarantine(e)) { <span class="badge amber">карантин</span> }
                        </td>
                        <td data-l="центр: ост. / дост." class="num">{{ trim(e.remaining) }} / {{ trim(e.centralAvailable) }}</td>
                        <td data-l="магазины: физ. / дост." class="num">{{ trim(e.storeOnHand) }} / {{ trim(e.storeAvailable) }}</td>
                      </tr>
                    }
                  </tbody>
                </table>
              </div>
            }
          </section>

          <section class="finished-report-losses">
            <h3>Потери за период</h3>
            @if (r.losses.length === 0) {
              <p class="muted">Потерь за период нет</p>
            } @else {
              <div class="finished-table-wrap">
                <table class="tbl stack finished-report-table">
                  <thead>
                    <tr class="th-row">
                      <th>Партия / продукт</th>
                      <th>Операция</th>
                      <th>Основание</th>
                      <th class="num">Количество</th>
                      <th class="num">Записей</th>
                    </tr>
                  </thead>
                  <tbody>
                    @for (l of r.losses; track $index) {
                      <tr class="finished-report-loss-row">
                        <td data-l="партия / продукт"><b>№{{ l.batchId }}</b> · {{ l.name }}</td>
                        <td data-l="операция">{{ lossKindLabel(l.kind) }}</td>
                        <td data-l="основание">{{ lossReason(l) }}</td>
                        <td data-l="количество" class="num">{{ trim(l.qty) }} {{ l.unit }}</td>
                        <td data-l="записей" class="num">{{ l.count }}</td>
                      </tr>
                    }
                  </tbody>
                </table>
              </div>
            }
          </section>

          <section class="finished-report-movements">
            <h3>Движения по партиям за период</h3>
            @if (r.movements.length === 0) {
              <p class="muted">Движений за период нет</p>
            } @else {
              <div class="finished-table-wrap">
                <table class="tbl stack finished-report-table finished-report-movements-table">
                  <thead>
                    <tr class="th-row">
                      <th>Партия / продукт</th>
                      <th>Единица</th>
                      <th class="num">Выпуск</th>
                      <th class="num">Резерв</th>
                      <th class="num">Снятие резерва</th>
                      <th class="num">Отгрузка</th>
                      <th class="num">Приёмка</th>
                      <th class="num">Возврат в центр</th>
                      <th class="num">Карантин</th>
                      <th class="num">Снятие</th>
                      <th class="num">Списание</th>
                      <th class="num">Излишек</th>
                      <th class="num">Недостача</th>
                    </tr>
                  </thead>
                  <tbody>
                    @for (m of r.movements; track m.batchId) {
                      <tr class="finished-report-movement-row">
                        <td data-l="партия / продукт">
                          <b>№{{ m.batchId }}</b> · {{ m.name }}
                          <div><small class="muted">{{ m.kind === 'prep' ? 'заготовка' : 'фасовка' }}</small></div>
                        </td>
                        <td data-l="единица">{{ stockUnit(m) }}</td>
                        <td data-l="выпуск" class="num">{{ trim(m.produced) }}</td>
                        <td data-l="резерв" class="num">{{ trim(m.reserve) }}</td>
                        <td data-l="снятие резерва" class="num">{{ trim(m.unreserve) }}</td>
                        <td data-l="отгрузка" class="num">{{ trim(m.ship) }}</td>
                        <td data-l="приёмка" class="num">{{ trim(m.receive) }}</td>
                        <td data-l="возврат в центр" class="num">{{ trim(m.returnCenter) }}</td>
                        <td data-l="карантин" class="num">{{ trim(m.hold) }}</td>
                        <td data-l="снятие" class="num">{{ trim(m.release) }}</td>
                        <td data-l="списание" class="num">{{ trim(m.writeoff) }}</td>
                        <td data-l="излишек" class="num">{{ trim(m.surplus) }}</td>
                        <td data-l="недостача" class="num">{{ trim(m.shortage) }}</td>
                      </tr>
                    }
                  </tbody>
                </table>
              </div>
            }
          </section>
        }
      </section>
    }
  `,
  styles: [`
    :host { display: block; }
    .bar { display: flex; align-items: center; flex-wrap: wrap; gap: 8px 14px; }
    .finished-head { margin-bottom: 10px; }
    .finished-head h2 { margin: 0; font-size: 16px; }
    .finished-meta { font-size: 12px; }
    .status {
      background: var(--green-soft); color: var(--green);
      border-radius: 8px; padding: 10px 12px; margin-bottom: 12px;
    }
    .finished-views { display: flex; flex-wrap: wrap; gap: 8px; margin-bottom: 12px; }
    .finished-views .btn.on { background: var(--brand-blue); border-color: var(--brand-blue); color: #fff; }
    .finished-views .btn.on:hover { background: var(--brand-blue-dark); border-color: var(--brand-blue-dark); }
    .finished-filters {
      display: grid; gap: 10px; align-items: end; margin-bottom: 12px;
      grid-template-columns: repeat(auto-fit, minmax(min(150px, 100%), 1fr));
    }
    .finished-filters input, .finished-filters select { width: 100%; min-width: 0; max-width: 100%; }
    .finished-filter-actions { display: flex; gap: 8px; flex-wrap: wrap; }
    .kpi.kpi-red .v { color: var(--red); }
    .kpi.kpi-amber .v { color: var(--amber); }
    .finished-totals { margin-bottom: 12px; }
    .finished-table-wrap { overflow-x: auto; }
    .finished-actions { display: flex; flex-wrap: wrap; gap: 6px; }
    .finished-card {
      border: 1px solid var(--border); border-radius: 8px; background: #fbfcfe;
      padding: 12px; margin: 6px 0 10px; overflow-wrap: anywhere; text-align: left;
    }
    .finished-card-row > td { background: #f8fafd; }
    .finished-card-row:hover td { background: #f8fafd; }
    .finished-card-head h3 { margin: 0; font-size: 14px; }
    .finished-card-meta {
      display: flex; flex-wrap: wrap; gap: 4px 14px; margin: 8px 0; font-size: 12.5px;
    }
    .finished-card-meta b { font-variant-numeric: tabular-nums; }
    .finished-locations-wrap { overflow-x: auto; margin-top: 8px; }
    .finished-locations { font-size: 13px; }
    .finished-action-row > td { background: #f8fafd; }
    .finished-action-row:hover td { background: #f8fafd; }
    .finished-action-form {
      border: 1px solid var(--border); border-radius: 8px; background: #fbfcfe;
      padding: 12px; margin: 6px 0 10px; text-align: left; overflow-wrap: anywhere;
    }
    .finished-action-form fieldset { border: 0; padding: 0; margin: 0; min-width: 0; }
    .finished-action-fields {
      display: grid; gap: 10px; align-items: end;
      grid-template-columns: repeat(auto-fit, minmax(min(150px, 100%), 1fr));
    }
    .finished-action-fields input, .finished-action-fields select { width: 100%; min-width: 0; max-width: 100%; }
    .finished-action-fields .grow { grid-column: 1 / -1; }
    .finished-action-buttons { margin-top: 10px; }
    .finished-movements-card { margin-top: 12px; }
    .finished-movements-card h4 { margin: 0 0 6px; font-size: 13px; }
    .finished-movements-wrap { overflow-x: auto; }
    .finished-card-movements { font-size: 12.5px; }
    .finished-journal, .finished-counts { min-width: 0; }
    .finished-counts-head { margin-bottom: 12px; }
    .central-count { margin: 12px 0; padding: 14px; overflow-wrap: anywhere; }
    .central-count-head { margin-bottom: 6px; }
    .central-count-line {
      display: flex; flex-wrap: wrap; gap: 8px 16px; align-items: center; justify-content: space-between;
      padding: 8px 0; border-bottom: 1px solid var(--border);
    }
    .central-count-name { min-width: 0; flex: 1 1 200px; }
    .central-count-name small { display: block; }
    .central-count-values { display: flex; flex-wrap: wrap; gap: 6px 14px; align-items: center; justify-content: flex-end; }
    .central-count-values .f { margin: 0; }
    .central-count-values input { width: 110px; max-width: 100%; min-width: 0; }
    .central-count-actions { margin-top: 10px; }
    .central-count-actions input { flex: 1 1 220px; min-width: 0; max-width: 100%; }
    .finished-report { min-width: 0; }
    .finished-report-head { margin-bottom: 12px; }
    .finished-report-range { display: flex; flex-wrap: wrap; gap: 10px; align-items: end; min-width: 0; }
    .finished-report-range .f { margin: 0; }
    .finished-report-range input { min-width: 0; max-width: 100%; }
    .finished-report-note { margin: 0 0 8px; font-size: 12px; }
    .finished-report-totals { margin-bottom: 10px; }
    .finished-report-rules { margin: 0 0 14px; font-size: 12px; }
    .finished-report section { margin-bottom: 18px; min-width: 0; }
    .finished-report h3 { margin: 0 0 8px; font-size: 14px; }
    .finished-report-table { font-size: 13px; }
    .finished-report-movements-table { font-size: 12.5px; }
    .red { color: var(--red); }
    @media (max-width: 700px) {
      .finished-card-cell { padding: 6px 0 !important; font-weight: 400 !important; }
      .finished-action-cell { padding: 6px 0 !important; font-weight: 400 !important; }
      .finished-card, .finished-action-form { padding: 10px; }
      .finished-actions { width: 100%; }
      .finished-actions .btn { flex: 1 1 auto; }
      .finished-actions small { flex: 1 1 100%; }
      .finished-views .btn { flex: 1 1 auto; }
      .finished-action-buttons .btn { flex: 1 1 auto; }
      .central-count { padding: 10px; }
      .central-count-values { justify-content: flex-start; width: 100%; }
      .central-count-values .f { flex: 1 1 100%; }
      .central-count-values input { width: 100%; }
      .finished-report-range { width: 100%; }
      .finished-report-range .f { flex: 1 1 130px; }
      .finished-report-range input { width: 100%; }
      .finished-report-head .btn { flex: 1 1 auto; }
    }
  `],
})
export class FinishedStockComponent implements OnInit {
  private http = inject(HttpClient);
  private route = inject(ActivatedRoute);
  private destroyRef = inject(DestroyRef);
  readonly auth = inject(AuthService);

  private readonly statuses = ['all', 'expired', 'soon', 'ok', 'quarantine'];
  private readonly limit = 100;

  readonly movementKinds: { value: string; label: string }[] = [
    { value: 'produce', label: 'Выпуск' },
    { value: 'consume_prep', label: 'Расход заготовки' },
    { value: 'reserve', label: 'Резерв' },
    { value: 'unreserve', label: 'Снятие резерва' },
    { value: 'ship', label: 'Отгрузка' },
    { value: 'receive', label: 'Приёмка' },
    { value: 'return_center', label: 'Возврат в центр' },
    { value: 'hold', label: 'Карантин' },
    { value: 'release', label: 'Снятие с карантина' },
    { value: 'writeoff', label: 'Списание' },
    { value: 'surplus', label: 'Излишек' },
    { value: 'shortage', label: 'Недостача' },
  ];
  private readonly movementLabels: Record<string, string> = Object.fromEntries(
    this.movementKinds.map((k) => [k.value, k.label]),
  );
  private readonly reasonLabels: Record<string, string> = {
    spoilage: 'порча',
    expiry: 'просрочка',
    breakage: 'бой',
    recall: 'отзыв',
    other: 'другое',
    checked_ok: 'проверено',
    mistake: 'ошибка',
    count: 'пересчёт',
    receipt: 'приёмка',
  };

  view = signal<FinishedView>('stock');

  status = 'all';
  q = '';
  storeId: number | null = null;
  skuId: number | null = null;
  expiresFrom = '';
  expiresTo = '';

  rows = signal<FinishedStockRow[]>([]);
  totals = signal<FinishedStockTotals | null>(null);
  preparations = signal<{unit: string; qty: number}[]>([]);
  today = signal('');
  warningDays = signal(3);
  busy = signal(false);
  error = signal('');
  info = signal('');

  openId = signal<number | null>(null);
  card = signal<FinishedStockCard | null>(null);
  cardBusy = signal(false);
  private stockRequest = 0;
  private cardRequest = 0;
  private journalRequest = 0;

  activeHold: number | null = null;
  holdDraft = { qty: 1, reasonCode: 'spoilage', reason: '', key: '' };
  activeDecision: number | null = null;
  decisionDraft = { action: 'writeoff', qty: 1, reasonCode: 'spoilage', reason: '', key: '' };

  journalKind = '';
  journalQ = '';
  journalBatch: number | null = null;
  journalStore: number | null = null;
  journalLocation = '';
  journalFrom = '';
  journalTo = '';
  movements = signal<FinishedMovement[]>([]);
  journalBusy = signal(false);

  counts = signal<CentralCount[]>([]);
  countsBusy = signal(false);
  approveReason: Record<number, string> = {};

  // ---- отчёт за период (Stage 3) ----
  report = signal<FinishedReport | null>(null);
  reportBusy = signal(false);
  notifyBusy = signal(false);
  private readonly initialReportPeriod = this.defaultReportPeriod();
  reportFrom = this.initialReportPeriod.from;
  reportTo = this.initialReportPeriod.to;

  anyBusy = computed(() => this.busy() || this.journalBusy() || this.countsBusy() || this.reportBusy() || this.notifyBusy());

  // Нормы заготовок имеют точность до 9 знаков. Остаток меньше 0,001 не равен нулю.
  trim = (n: number) => String(Number(n.toFixed(9)));
  fmtMoney = fmtMoney;
  fmtCost = fmtCost;
  fmtDateTime = fmtDateTime;

  ngOnInit(): void {
    const initial = this.route.snapshot.queryParamMap.get('status');
    if (initial && this.statuses.includes(initial)) this.status = initial;
    // ссылки с дашборда могут менять status, оставаясь на той же вкладке
    this.route.queryParams.pipe(takeUntilDestroyed(this.destroyRef)).subscribe((p) => {
      const raw = typeof p['status'] === 'string' ? p['status'] : '';
      const next = this.statuses.includes(raw) ? raw : 'all';
      if (next !== this.status) {
        this.status = next;
        void this.load();
      }
    });
    void this.load();
  }

  /** Партия на карантине: удержание или заморозка в центре, заморозка в магазинах или открытые расхождения приёмки. */
  isQuarantine(r: FinishedStockRow): boolean {
    return r.held || r.centralFrozen > 0 || r.returnedToCenter > 0 || r.storeFrozen > 0 || r.storeQuarantined + r.storeUnresolved > 0;
  }

  stockUnit(item: { kind: 'prep' | 'sku'; unit: string } | FinishedMovement): string {
    return ('batchKind' in item ? item.batchKind : item.kind) === 'sku' ? 'уп.' : item.unit;
  }

  // Срок ограничивает отгрузку. Для утилизации просроченный остаток тоже сначала изолируют.
  holdLimit(r: FinishedStockRow): number {
    return Math.max(0, Number((r.remaining - r.reserved - r.centralFrozen).toFixed(9)));
  }

  /** Подпись вида партии: вес фасовки SKU или «заготовка». */
  kindLabel(r: FinishedStockRow): string {
    if (r.kind !== 'sku') return 'заготовка';
    if (r.skuWeight == null) return 'фасовка';
    return fmtQty(r.skuWeight, r.unit);
  }

  movementLabel(kind: string): string {
    return this.movementLabels[kind] ?? kind;
  }

  codeLabel(code: string | null | undefined): string {
    if (!code) return '—';
    return this.reasonLabels[code] ?? code;
  }

  locationLabel(location: string, store: string | null = null): string {
    if (location === 'central') return 'Центр';
    if (location === 'transit') return 'В пути';
    if (location === 'store') return store ? `Магазин: ${store}` : 'Магазин';
    return location || '—';
  }

  movementReason(m: FinishedMovement): string {
    const parts: string[] = [];
    if (m.reasonCode) parts.push(this.codeLabel(m.reasonCode));
    if (m.reason) parts.push(m.reason);
    return parts.join(' · ') || '—';
  }

  actorLabel(m: FinishedMovement): string {
    return m.actorName || m.actorLogin || '—';
  }

  countStatusLabel(status: string): string {
    if (status === 'counting') return 'считается';
    if (status === 'submitted') return 'отправлен';
    if (status === 'approved') return 'утверждён';
    if (status === 'cancelled') return 'отменён';
    return status;
  }

  switchView(v: FinishedView): void {
    if (this.view() === v) return;
    this.view.set(v);
    this.error.set('');
    this.info.set('');
    if (v === 'stock') void this.load();
    else if (v === 'journal') void this.loadMovements();
    else if (v === 'counts') void this.loadCounts();
    else void this.loadReport();
  }

  refresh(): void {
    const v = this.view();
    if (v === 'stock') void this.load();
    else if (v === 'journal') void this.loadMovements();
    else if (v === 'counts') void this.loadCounts();
    else void this.loadReport();
  }

  /** Сегодняшняя дата по Белграду в формате YYYY-MM-DD. */
  private belgradeToday(): string {
    try {
      return new Intl.DateTimeFormat('en-CA', {
        timeZone: 'Europe/Belgrade', year: 'numeric', month: '2-digit', day: '2-digit',
      }).format(new Date());
    } catch {
      return new Date().toISOString().slice(0, 10);
    }
  }

  /** Период отчёта по умолчанию: последние 30 дней по сегодняшнюю дату включительно. */
  private defaultReportPeriod(): { from: string; to: string } {
    const to = this.belgradeToday();
    const from = new Date(Date.parse(`${to}T00:00:00Z`) - 30 * 86_400_000).toISOString().slice(0, 10);
    return { from, to };
  }

  async load(): Promise<void> {
    const request = ++this.stockRequest;
    this.busy.set(true);
    this.error.set('');
    try {
      const params: Record<string, string> = { status: this.status || 'all', limit: String(this.limit) };
      const query = this.q.trim();
      if (query) params['q'] = query;
      if (this.storeId != null) params['storeId'] = String(this.storeId);
      if (this.skuId != null) params['skuId'] = String(this.skuId);
      if (this.expiresFrom) params['expiresFrom'] = this.expiresFrom;
      if (this.expiresTo) params['expiresTo'] = this.expiresTo;
      const res = await firstValueFrom(this.http.get<FinishedStockResponse>('/api/production/stock', { params }));
      if (request !== this.stockRequest) return;
      this.rows.set(res.rows ?? []);
      this.totals.set(res.totals ?? null);
      this.preparations.set(res.centralPreparations ?? []);
      this.today.set(res.today ?? '');
      this.warningDays.set(res.warningDays ?? 3);
      if (this.openId() !== null) {
        const row = this.rows().find((r) => r.batchId === this.openId());
        if (row) await this.openCard(row);
        else this.hideCard();
      }
    } catch (e) {
      if (request !== this.stockRequest) return;
      this.rows.set([]);
      this.totals.set(null);
      this.hideCard();
      this.error.set(httpErr(e));
    } finally {
      if (request === this.stockRequest) this.busy.set(false);
    }
  }

  reset(): void {
    this.status = 'all';
    this.q = '';
    this.storeId = null;
    this.skuId = null;
    this.expiresFrom = '';
    this.expiresTo = '';
    this.error.set('');
    this.info.set('');
    void this.load();
  }

  async loadMovements(): Promise<void> {
    const request = ++this.journalRequest;
    this.journalBusy.set(true);
    this.error.set('');
    try {
      const params: Record<string, string> = { limit: '200' };
      if (this.journalKind) params['kind'] = this.journalKind;
      if (this.journalBatch != null) params['batchId'] = String(this.journalBatch);
      if (this.journalStore != null) params['storeId'] = String(this.journalStore);
      const query = this.journalQ.trim();
      if (query) params['q'] = query;
      if (this.journalLocation) params['location'] = this.journalLocation;
      if (this.journalFrom) params['from'] = this.journalFrom;
      if (this.journalTo) params['to'] = this.journalTo;
      const res = await firstValueFrom(this.http.get<FinishedMovement[]>('/api/production/movements', { params }));
      if (request !== this.journalRequest) return;
      this.movements.set(res ?? []);
    } catch (e) {
      if (request !== this.journalRequest) return;
      this.movements.set([]);
      this.error.set(httpErr(e));
    } finally {
      if (request === this.journalRequest) this.journalBusy.set(false);
    }
  }

  resetJournal(): void {
    this.journalKind = '';
    this.journalQ = '';
    this.journalBatch = null;
    this.journalStore = null;
    this.journalLocation = '';
    this.journalFrom = '';
    this.journalTo = '';
    this.error.set('');
    this.info.set('');
    void this.loadMovements();
  }

  async loadCounts(): Promise<void> {
    this.countsBusy.set(true);
    this.error.set('');
    try {
      const res = await firstValueFrom(this.http.get<CentralCount[]>('/api/production/stock/counts'));
      this.counts.set(res ?? []);
    } catch (e) {
      this.error.set(httpErr(e));
    } finally {
      this.countsBusy.set(false);
    }
  }

  /** Отчёт по срокам, потерям и движениям готовой продукции за период. */
  async loadReport(): Promise<void> {
    this.reportBusy.set(true);
    this.error.set('');
    try {
      const params: Record<string, string> = {};
      if (this.reportFrom) params['from'] = this.reportFrom;
      if (this.reportTo) params['to'] = this.reportTo;
      const res = await firstValueFrom(this.http.get<FinishedReport>('/api/production/stock/report', { params }));
      this.report.set(res);
      if (res.from) this.reportFrom = res.from;
      if (res.to) this.reportTo = res.to;
    } catch (e) {
      this.error.set(httpErr(e));
    } finally {
      this.reportBusy.set(false);
    }
  }

  resetReport(): void {
    const period = this.defaultReportPeriod();
    this.reportFrom = period.from;
    this.reportTo = period.to;
    this.error.set('');
    this.info.set('');
    void this.loadReport();
  }

  /** Ручной запуск проверки сроков: сервер создаёт уведомления о просрочке и скором истечении. */
  async notifyExpired(): Promise<void> {
    if (this.notifyBusy()) return;
    this.notifyBusy.set(true);
    this.error.set('');
    this.info.set('');
    try {
      const res = await firstValueFrom(this.http.post<FinishedNotifyResult>('/api/production/stock/notify', {}));
      const created = res?.notified ?? res?.created?.length ?? 0;
      this.info.set(`Проверка уведомлений: создано ${created}`);
      await this.loadReport();
    } catch (e) {
      this.error.set(httpErr(e));
    } finally {
      this.notifyBusy.set(false);
    }
  }

  lossKindLabel(kind: string): string {
    if (kind === 'writeoff') return 'Списание';
    if (kind === 'shortage') return 'Недостача';
    return kind;
  }

  lossReason(l: FinishedReportLoss): string {
    const parts: string[] = [];
    if (l.reasonCode) parts.push(this.codeLabel(l.reasonCode));
    if (l.reason) parts.push(l.reason);
    return parts.join(' · ') || '—';
  }

  async startCount(): Promise<void> {
    if (this.countsBusy()) return;
    this.countsBusy.set(true);
    this.error.set('');
    this.info.set('');
    try {
      await firstValueFrom(this.http.post('/api/production/stock/counts', { key: crypto.randomUUID() }));
      this.info.set('Пересчёт центра начат. Введите фактическое количество');
      await this.loadCounts();
    } catch (e) {
      this.error.set(httpErr(e));
    } finally {
      this.countsBusy.set(false);
    }
  }

  private qtyOk(value: unknown, kind: 'sku' | 'prep', allowZero = false): boolean {
    if (value === null || value === undefined || String(value).trim() === '') return false;
    const n = Number(value);
    if (!Number.isFinite(n)) return false;
    if (kind === 'sku' && !Number.isInteger(n)) return false;
    return allowZero ? n >= 0 : n > 0;
  }

  countReady(c: CentralCount): boolean {
    return c.items.every((l) => this.qtyOk(l.counted, l.kind, true) && Number(l.counted) <= 1e9);
  }

  async submitCount(c: CentralCount): Promise<void> {
    if (this.countsBusy() || !this.countReady(c)) return;
    this.countsBusy.set(true);
    this.error.set('');
    this.info.set('');
    try {
      await firstValueFrom(this.http.post('/api/production/stock/counts/submit', {
        id: c.id,
        key: crypto.randomUUID(),
        items: c.items.map((l) => ({ batchId: l.batchId, counted: Number(l.counted) })),
      }));
      this.info.set('Пересчёт отправлен на утверждение');
      await this.loadCounts();
    } catch (e) {
      this.error.set(httpErr(e));
    } finally {
      this.countsBusy.set(false);
    }
  }

  approveReady(c: CentralCount): boolean {
    return [...(this.approveReason[c.id] ?? '').trim()].length >= 3;
  }

  async approveCount(c: CentralCount): Promise<void> {
    const reason = (this.approveReason[c.id] ?? '').trim();
    if (this.countsBusy() || !this.approveReady(c)) return;
    this.countsBusy.set(true);
    this.error.set('');
    this.info.set('');
    try {
      await firstValueFrom(this.http.post('/api/production/stock/counts/approve', {
        id: c.id,
        reason,
        key: crypto.randomUUID(),
      }));
      delete this.approveReason[c.id];
      this.info.set('Пересчёт утверждён, остаток скорректирован');
      await this.loadCounts();
    } catch (e) {
      this.error.set(httpErr(e));
    } finally {
      this.countsBusy.set(false);
    }
  }

  openHold(r: FinishedStockRow): void {
    this.activeDecision = null;
    this.activeHold = r.batchId;
    this.error.set('');
    this.info.set('');
    this.holdDraft = { qty: Math.min(1, this.holdLimit(r)), reasonCode: r.expiryStatus === 'expired' ? 'expiry' : 'spoilage',
      reason: '', key: crypto.randomUUID() };
  }

  closeHold(): void {
    this.activeHold = null;
  }

  invalidHold(r: FinishedStockRow): boolean {
    const qty = Number(this.holdDraft.qty);
    return !this.qtyOk(this.holdDraft.qty, r.kind) || !Number.isFinite(qty) ||
      qty > this.holdLimit(r) || [...this.holdDraft.reason.trim()].length < 3;
  }

  saveHold(r: FinishedStockRow): void {
    if (this.invalidHold(r)) return;
    void this.postCentral('/hold', {
      batchId: r.batchId,
      qty: Number(this.holdDraft.qty),
      reasonCode: this.holdDraft.reasonCode,
      reason: this.holdDraft.reason.trim(),
      key: this.holdDraft.key,
    }, 'Количество отправлено в карантин');
  }

  openDecision(r: FinishedStockRow): void {
    this.activeHold = null;
    this.activeDecision = r.batchId;
    this.error.set('');
    this.info.set('');
    this.decisionDraft = {
      action: 'writeoff',
      qty: r.centralFrozen,
      reasonCode: r.expiryStatus === 'expired' ? 'expiry' : 'spoilage',
      reason: '',
      key: crypto.randomUUID(),
    };
  }

  closeDecision(): void {
    this.activeDecision = null;
  }

  decisionCodes(): { value: string; label: string }[] {
    return this.decisionDraft.action === 'release'
      ? [{ value: 'checked_ok', label: 'Проверено' }, { value: 'mistake', label: 'Ошибка' }, { value: 'other', label: 'Другое' }]
      : [{ value: 'spoilage', label: 'Порча' }, { value: 'expiry', label: 'Просрочка' }, { value: 'breakage', label: 'Бой' },
          { value: 'recall', label: 'Отзыв' }, { value: 'other', label: 'Другое' }];
  }

  resetDecisionCode(): void {
    this.decisionDraft.reasonCode = this.decisionCodes()[0].value;
  }

  invalidDecision(r: FinishedStockRow): boolean {
    const qty = Number(this.decisionDraft.qty);
    return !this.qtyOk(this.decisionDraft.qty, r.kind) || !Number.isFinite(qty) ||
      qty > Number(r.centralFrozen) || [...this.decisionDraft.reason.trim()].length < 3;
  }

  saveDecision(r: FinishedStockRow): void {
    if (this.invalidDecision(r)) return;
    const action = this.decisionDraft.action;
    const message = action === 'writeoff' ? 'Количество списано' : 'Карантин снят';
    void this.postCentral('/' + action, {
      batchId: r.batchId,
      qty: Number(this.decisionDraft.qty),
      reasonCode: this.decisionDraft.reasonCode,
      reason: this.decisionDraft.reason.trim(),
      key: this.decisionDraft.key,
    }, message);
  }

  private async postCentral(path: string, body: object, message: string): Promise<void> {
    if (this.busy()) return;
    this.busy.set(true);
    this.error.set('');
    this.info.set('');
    try {
      await firstValueFrom(this.http.post('/api/production/stock' + path, body));
      this.info.set(message);
      this.activeHold = null;
      this.activeDecision = null;
      await this.load();
    } catch (e) {
      this.error.set(httpErr(e));
    } finally {
      this.busy.set(false);
    }
  }

  async openCard(r: FinishedStockRow): Promise<void> {
    const request = ++this.cardRequest;
    const id = r.batchId;
    this.openId.set(id);
    this.card.set(null);
    this.cardBusy.set(true);
    this.error.set('');
    try {
      const params: Record<string,string> = {};
      if (this.storeId != null) params['storeId'] = String(this.storeId);
      const res = await firstValueFrom(this.http.get<FinishedStockCard>('/api/production/stock/' + id, {params}));
      if (request === this.cardRequest && this.openId() === id) {
        this.card.set(res);
        this.cardBusy.set(false);
      }
    } catch (e) {
      if (request === this.cardRequest && this.openId() === id) {
        this.error.set(httpErr(e));
        this.openId.set(null);
        this.cardBusy.set(false);
      }
    }
  }

  hideCard(): void {
    this.openId.set(null);
    this.card.set(null);
    this.cardBusy.set(false);
  }
}
