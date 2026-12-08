import { ChangeDetectionStrategy, Component, computed, inject, signal } from '@angular/core';
import { ApiService } from '../core/api.service';
import {
  SupplierAnalytics,
  SupplierAnalyticsInsight,
  SupplierAnalyticsRow,
  SupplierInvoiceDetail,
  SupplierKind,
  SupplierPriceCompare,
} from '../core/models';

type Activity = 'all' | 'active' | 'silent' | 'idle';
type SortKey = 'net' | 'docs' | 'days' | 'name';
type DrawerTab = 'overview' | 'docs' | 'prices' | 'dict';

const todayIso = (): string => new Date().toISOString().slice(0, 10);
const minusDays = (iso: string, days: number): string => {
  const d = new Date(`${iso}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() - days);
  return d.toISOString().slice(0, 10);
};

@Component({
  selector: 'app-suppliers',
  standalone: true,
  changeDetection: ChangeDetectionStrategy.OnPush,
  host: { '(document:keydown.escape)': 'onEscape()' },
  template: `
    <div class="bar">
      <div>
        <h1 class="page-title" style="margin:0">🚚 Поставщики</h1>
        <p class="sub" style="margin:4px 0 0">
          Кабинет закупок: кто поставляет, сколько и по какой цене, где риск и что требует действия.
        </p>
      </div>
      <div class="seg" role="group" aria-label="Режим раздела">
        <button type="button" class="seg-btn" [class.on]="view() === 'cabinet'" (click)="setView('cabinet')">Кабинет</button>
        <button type="button" class="seg-btn" [class.on]="view() === 'prices'" (click)="setView('prices')">Сравнение цен</button>
      </div>
    </div>

    @if (view() === 'cabinet') {

      <div class="filters">
        <div class="seg" role="group" aria-label="Тип поставщика">
          @for (k of kinds; track k.id) {
            <button type="button" class="seg-btn" [class.on]="kind() === k.id" (click)="setKind(k.id)"
                    [attr.aria-pressed]="kind() === k.id">{{ k.label }}</button>
          }
        </div>
        <label class="fld">Период с <input type="date" [value]="from()" (change)="setFrom($event)" /></label>
        <label class="fld">по <input type="date" [value]="to()" (change)="setTo($event)" /></label>
        <div class="seg" role="group" aria-label="Быстрый период">
          @for (p of presets; track p.days) {
            <button type="button" class="seg-btn" (click)="preset(p.days)">{{ p.label }}</button>
          }
        </div>
        <label class="fld">Активность
          <select [value]="activity()" (change)="setActivity($event)">
            <option value="all">все</option>
            <option value="active">активны 90 дней</option>
            <option value="silent">молчат &gt; 30 дней</option>
            <option value="idle">без закупок</option>
          </select>
        </label>
        <label class="fld">Сортировка
          <select [value]="sort()" (change)="setSort($event)">
            <option value="net">по закупкам</option>
            <option value="docs">по документам</option>
            <option value="days">по давности</option>
            <option value="name">по имени</option>
          </select>
        </label>
        <label class="fld grow">Поиск
          <input type="search" placeholder="имя, категория" [value]="search()" (input)="setSearch($event)" />
        </label>
      </div>

      @if (loading()) {
        <p class="sub" style="margin:16px 0">Считаю закупки…</p>
      } @else if (error()) {
        <p class="sub" style="margin:16px 0">{{ error() }}</p>
      } @else {
        @if (data(); as d) {
        <div class="kpis">
          <div class="kpi"><span>Поставщики</span><b>{{ d.totals.suppliers }}</b><small>{{ d.totals.withPurchases }} с покупками</small></div>
          <div class="kpi"><span>Активны 90 дн</span><b>{{ d.totals.active90 }}</b><small>из {{ d.totals.withPurchases }}</small></div>
          <div class="kpi"><span>Закупки за период</span><b>{{ moneyShort(d.totals.net) }}</b><small>{{ d.totals.docs }} документов</small></div>
          <div class="kpi" [class.warn]="d.totals.top3SharePct > 60"><span>Топ-3</span><b>{{ d.totals.top3SharePct }}%</b><small>закупок</small></div>
          <div class="kpi" [class.warn]="d.totals.withoutPib > 0"><span>Без PIB</span><b>{{ d.totals.withoutPib }}</b><small>в справочнике</small></div>
          <div class="kpi"><span>Фото-архив</span><b>{{ d.totals.photoInvoices }}</b><small>фактур без прихода</small></div>
        </div>

        @if (d.insights.length) {
          <div class="insights" aria-label="Требует внимания">
            @for (i of d.insights; track i.code + i.text) {
              <div class="insight" [class]="'insight ' + i.severity">
                <span class="dot" aria-hidden="true"></span>
                <span class="txt">{{ i.text }}</span>
                @if (i.supplierName) {
                  <button type="button" class="mini" (click)="openSupplier(i.supplierName)">открыть</button>
                }
              </div>
            }
          </div>
        }

        <div class="table-wrap panel">
          <div class="trow thead" role="row">
            <span>Поставщик</span>
            <span>Категории</span>
            <span class="num">Закупки</span>
            <span class="num">Доля</span>
            <span class="num">Док.</span>
            <span>Последняя</span>
            <span class="num">Дней</span>
            <span class="num">Тренд</span>
          </div>
          @for (r of rows(); track r.name) {
            <button type="button" class="trow" (click)="openSupplier(r.name)" [attr.aria-label]="'Открыть ' + r.name">
              <span class="name">
                <b>{{ r.name }}</b>
                @if (r.kind === 'own') { <em class="own">своя точка</em> }
                @if (r.docs > 0 && !r.requisites.pib) { <em class="badge-warn">без PIB</em> }
              </span>
              <span class="cats">{{ r.categories.join(', ') || '—' }}</span>
              <span class="num">{{ moneyShort(r.net) }}</span>
              <span class="num share"><span class="share-bar" [style.width.%]="r.sharePct"></span><span class="share-num">{{ r.sharePct }}%</span></span>
              <span class="num">{{ r.docs }}</span>
              <span class="last">{{ r.last ? dmy(r.last) : '—' }}</span>
              <span class="num" [class.stale]="(r.daysSince ?? 0) > 30">{{ r.daysSince ?? '—' }}</span>
              <span class="num trend" [class.trend-up]="(r.trendPct ?? 0) > 0" [class.trend-down]="(r.trendPct ?? 0) < 0">
                {{ r.trendPct == null ? '—' : (r.trendPct > 0 ? '+' : '') + r.trendPct + '%' }}
              </span>
            </button>
          } @empty {
            <p class="sub" style="padding:14px">Нет поставщиков под выбранные фильтры.</p>
          }
        </div>
        <p class="sub" style="margin:8px 0 0">
          Период {{ dmy(d.from) }} – {{ dmy(d.to) }} · суммы без PDV · «Тренд» — последние 3 месяца к предыдущим 3.
        </p>
        }
      }
    } @else {
      <div class="filters">
        <label class="fld">Период с <input type="date" [value]="from()" (change)="setFrom($event)" /></label>
        <label class="fld">по <input type="date" [value]="to()" (change)="setTo($event)" /></label>
        <label class="fld">Категория
          <select [value]="cmpCategory()" (change)="setCmpCategory($event)">
            <option value="">все</option>
            @for (c of cmp()?.categories ?? []; track c) {
              <option [value]="c">{{ c }}</option>
            }
          </select>
        </label>
        <label class="fld grow">Поиск <input type="search" placeholder="материал" [value]="cmpSearch()" (input)="setCmpSearch($event)" /></label>
        <label class="chk"><input type="checkbox" [checked]="cmpGapOnly()" (change)="setGapOnly($event)" /> только с переплатой</label>
      </div>

      @if (cmpLoading()) {
        <p class="sub" style="margin:16px 0">Сравниваю цены…</p>
      } @else if (cmpError()) {
        <p class="sub" style="margin:16px 0">{{ cmpError() }}</p>
      } @else {
        @if (cmp(); as c) {
        <div class="kpis">
          <div class="kpi"><span>Сравнимых материалов</span><b>{{ cmpRows().length }}</b><small>у 2+ поставщиков</small></div>
          <div class="kpi"><span>Поставщиков</span><b>{{ cmpSupplierCount() }}</b><small>в сравнении</small></div>
          <div class="kpi" [class.warn]="cmpSavings() > 0"><span>Потенциальная переплата</span><b>{{ moneyShort(cmpSavings()) }}</b><small>если брать не по лучшей цене</small></div>
        </div>

        <div class="table-wrap panel">
          <div class="trow cmp-thead" role="row">
            <span>Материал</span>
            <span class="num">Пост.</span>
            <span class="num">Лучшая цена</span>
            <span class="num">Медиана</span>
            <span class="num">Переплата</span>
            <span></span>
          </div>
          @for (r of cmpRows(); track r.materialId) {
            <button type="button" class="trow cmp" (click)="toggleCmp(r.materialId)" [attr.aria-expanded]="cmpExpanded() === r.materialId">
              <span class="name"><b>{{ r.name }}</b><small>{{ r.category }}</small></span>
              <span class="num">{{ r.offers.length }}</span>
              <span class="num best-cell"><b>{{ r.bestPrice }}</b><small>{{ r.unit }} · {{ r.bestSupplier }}</small></span>
              <span class="num">{{ r.medianPrice }}</span>
              <span class="num" [class.up]="r.overspend > 0">{{ moneyShort(r.overspend) }}</span>
              <span class="chev">{{ cmpExpanded() === r.materialId ? '▾' : '▸' }}</span>
            </button>
            @if (cmpExpanded() === r.materialId) {
              <div class="offers">
                <div class="off-head">
                  <span>Поставщик</span><span>Последняя</span><span class="num">Цена</span><span class="num">Кол-во</span><span class="num">Δ к лучшей</span>
                </div>
                @for (o of r.offers; track o.supplier) {
                  <div class="off-row" [class.best]="o.price === r.bestPrice">
                    <span>{{ o.supplier }}</span>
                    <span>{{ dmy(o.lastDate) }}</span>
                    <span class="num">{{ o.lastPrice }} · ср. {{ o.price }}</span>
                    <span class="num">{{ qty(o.qty) }} {{ r.unit }}</span>
                    <span class="num" [class.up]="o.deltaPct > 0">{{ o.deltaPct > 0 ? '+' : '' }}{{ o.deltaPct }}%</span>
                  </div>
                }
              </div>
            }
          } @empty {
            <p class="sub" style="padding:14px">
              За период нет материалов, которые покупаются у двух и более поставщиков. Сравнение появится, как только один товар начнут брать у разных поставщиков.
            </p>
          }
        </div>
        <p class="sub" style="margin:8px 0 0">
          Только проведённые накладные · цены без PDV · переплата = объём × (средняя цена − лучшая).
        </p>
        }
      }
    }

    @if (selected(); as r) {
      <div class="drawer-backdrop" (click)="closeDrawer()"></div>
      <aside class="drawer panel" role="dialog" aria-modal="true" [attr.aria-label]="'Поставщик ' + r.name">
        <header class="drawer-head">
          <div>
            <div class="kicker">
              {{ r.kind === 'own' ? 'Своя точка' : 'Внешний поставщик' }}
              @if (r.code) { · {{ r.code }} }
            </div>
            <h2>{{ r.name }}</h2>
            <div class="sub">{{ r.categories.join(', ') || 'категории не определены' }}</div>
          </div>
          <button type="button" class="icon" (click)="closeDrawer()" aria-label="Закрыть">×</button>
        </header>

        <div class="drawer-kpis">
          <div><span>Закупки</span><b>{{ moneyShort(r.net) }}</b></div>
          <div><span>Доля</span><b>{{ r.sharePct }}%</b></div>
          <div><span>Документы</span><b>{{ r.docs }}</b></div>
          <div><span>Последняя</span><b>{{ r.last ? dmy(r.last) : '—' }}</b></div>
          <div><span>Интервал</span><b>{{ r.intervalDays != null ? r.intervalDays + ' дн' : '—' }}</b></div>
        </div>

        <nav class="dtabs" aria-label="Разделы карточки">
          @for (t of drawerTabs; track t.id) {
            <button type="button" class="dtab" [class.on]="drawerTab() === t.id" (click)="drawerTab.set(t.id)">{{ t.label }}</button>
          }
        </nav>

        @switch (drawerTab()) {
          @case ('overview') {
            <section class="sec">
              <h3>Динамика закупок</h3>
              <svg class="spark" viewBox="0 0 320 64" preserveAspectRatio="none" aria-label="Закупки по месяцам">
                <polyline [attr.points]="spark(r.months, 320, 60)" />
              </svg>
              <div class="spark-labels">
                @for (l of monthLabels(); track l; let i = $index) {
                  <span>{{ i % 3 === 0 ? l : '' }}</span>
                }
              </div>
              <div class="facts">
                <span>Средний чек <b>{{ r.avgCheck == null ? '—' : moneyShort(r.avgCheck) }}</b></span>
                <span>Позиций <b>{{ r.materials }}</b></span>
                <span>Тренд <b [class.up]="(r.trendPct ?? 0) > 0" [class.down]="(r.trendPct ?? 0) < 0">{{ r.trendPct == null ? '—' : (r.trendPct > 0 ? '+' : '') + r.trendPct + '%' }}</b></span>
              </div>
            </section>

            <section class="sec">
              <h3>Реквизиты</h3>
              <div class="req-grid">
                <div><span>PIB</span><b [class.miss]="!r.requisites.filled.pib">{{ r.requisites.pib || 'не заполнен' }}</b></div>
                <div><span>MB</span><b [class.miss]="!r.requisites.filled.mb">{{ r.requisites.mb || 'не заполнен' }}</b></div>
                <div><span>Счёт</span><b [class.miss]="!r.requisites.filled.accounts">{{ r.requisites.accounts.join(', ') || 'не заполнен' }}</b></div>
                <div><span>GLN</span><b [class.miss]="!r.requisites.filled.gln">{{ r.requisites.gln || '—' }}</b></div>
                <div><span>Контакт</span><b [class.miss]="!r.requisites.filled.contact">{{ r.requisites.contact || r.requisites.phone || r.requisites.email || '—' }}</b></div>
                <div><span>Адрес</span><b>{{ r.requisites.address || '—' }}</b></div>
              </div>
            </section>

            <section class="sec">
              <h3>Крупнейшие позиции</h3>
              @for (m of r.topMaterials.slice(0, 5); track m.materialId) {
                <div class="mat-row">
                  <span class="mat-name">{{ m.name }}</span>
                  <span class="num">{{ m.price }} дин/{{ m.unit }}</span>
                  <span class="num">{{ m.sharePct }}%</span>
                </div>
              } @empty {
                <p class="sub">За период закупок не было.</p>
              }
            </section>
          }

          @case ('docs') {
            <section class="sec">
              <h3>Проведённые накладные <small>{{ r.recentDocs.length }} из {{ r.docs }}</small></h3>
              @for (d of r.recentDocs; track d.number + d.date) {
                <div class="doc-row2">
                  <span class="mono">{{ d.number }}</span>
                  <span>{{ dmy(d.date) }}</span>
                  <span class="num">{{ moneyShort(d.net) }}</span>
                  <span class="chip" [class.rev]="d.status === 'reversed'">{{ d.status === 'reversed' ? 'отменена' : 'проведена' }}</span>
                </div>
              } @empty {
                <p class="sub">Проведённых накладных за период нет.</p>
              }
            </section>
            <section class="sec">
              <h3>Фото-архив фактур</h3>
              <p class="sub" style="margin:0 0 8px">Оцифрованные фактуры не меняют склад — это документы для сверки.</p>
              @for (p of r.photoInvoices; track p.id) {
                <button type="button" class="doc-row2 btn-row" (click)="openInvoice(p.id)">
                  <span class="mono">{{ p.number }}</span>
                  <span>{{ dmy(p.date) }}</span>
                  <span class="num">{{ p.gross == null ? '—' : moneyShort(p.gross) }}</span>
                  <span class="chip photo">📷 фото</span>
                </button>
              } @empty {
                <p class="sub">Фото-фактур нет.</p>
              }
            </section>
          }

          @case ('prices') {
            <section class="sec">
              <h3>Цены по позициям</h3>
              <div class="price-head">
                <span>Материал</span><span class="num">Кол-во</span><span class="num">Цена</span><span class="num">Δ</span>
              </div>
              @for (m of r.topMaterials; track m.materialId) {
                <div class="price-row">
                  <span class="mat-name">{{ m.name }}<small>{{ m.category }}</small></span>
                  <span class="num">{{ qty(m.qty) }} {{ m.unit }}</span>
                  <span class="num">{{ m.price }} дин/{{ m.unit }}</span>
                  <span class="num" [class.up]="(m.priceDeltaPct ?? 0) > 0" [class.down]="(m.priceDeltaPct ?? 0) < 0">
                    {{ m.priceDeltaPct == null ? '—' : (m.priceDeltaPct > 0 ? '+' : '') + m.priceDeltaPct + '%' }}
                  </span>
                </div>
              } @empty {
                <p class="sub">Цен за период нет.</p>
              }
              <p class="sub" style="margin:10px 0 0">Δ — к предыдущему периоду такой же длины.</p>
            </section>
          }

          @case ('dict') {
            <section class="sec">
              <h3>Словарь поставщика</h3>
              <div class="facts col">
                <span>Строк словаря <b>{{ r.dictionary.memory }}</b></span>
                <span>Кодов поставщика <b>{{ r.dictionary.codes }}</b></span>
                <span>Сопоставлено материалов <b>{{ r.dictionary.matchedMaterials }} из {{ r.materials }}</b></span>
              </div>
              <div class="coverage">
                <div class="coverage-bar" [style.width.%]="coveragePct(r)"></div>
              </div>
              <p class="sub" style="margin:8px 0 0">
                Чем выше покрытие, тем точнее «умный приход» и сравнение цен. Низкое покрытие — кандидат на донастройку словаря.
              </p>
            </section>
          }
        }
      </aside>
    }

    @if (opened(); as o) {
      <div class="invoice-backdrop" (click)="closeInvoice()"></div>
      <section class="panel invoice-modal" role="dialog" aria-modal="true">
        <header class="inv-head2">
          <div>
            <div class="kicker">{{ o.supplier.name }}</div>
            <h2>Накладная № {{ o.number }}</h2>
            <div class="sub">{{ dmy(o.date) }}</div>
          </div>
          <div class="inv-actions">
            @if (o.sourceFile) {
              <button type="button" class="mini" (click)="openPhoto()">📷 фото</button>
            }
            <button type="button" class="icon" (click)="closeInvoice()" aria-label="Закрыть">×</button>
          </div>
        </header>
        <div class="inv-parties">
          <div><span>Поставщик</span><b>{{ o.supplier.legalName || o.supplier.name }}</b><small>{{ o.supplier.address }} · PIB {{ o.supplier.pib }}</small></div>
          <div><span>Получатель</span><b>MIX MARKT GASTRO DOO</b><small>{{ o.recipient || 'Smederevo · PIB 114917301' }}</small></div>
        </div>
        @if (o.items.length) {
          <div class="inv-table">
            <div class="inv-tr th"><span>Товар</span><span class="num">Кол-во</span><span class="num">Сумма</span></div>
            @for (l of o.items; track l.position) {
              <div class="inv-tr">
                <span>{{ l.name }}<small>{{ l.ident }} · {{ l.price }} / {{ unitLabel(l.unit) }}</small></span>
                <span class="num">{{ qty(l.qty) }} {{ unitLabel(l.unit) }}</span>
                <span class="num">{{ money(l.net) }}</span>
              </div>
            }
          </div>
        } @else {
          <p class="sub">Позиции ещё не оцифрованы.</p>
        }
        <div class="inv-totals">
          @if (o.net != null) { <span>Без PDV <b>{{ money(o.net) }}</b></span> }
          @if (o.vat != null) { <span>PDV <b>{{ money(o.vat) }}</b></span> }
          <span class="grand">К оплате <b>{{ money(o.gross) }}</b></span>
        </div>
      </section>
    }

    @if (photoOpen() && opened()?.sourceFile) {
      <div class="photo-overlay" (click)="closePhoto()">
        <figure class="photo-card" role="dialog" aria-modal="true">
          <button type="button" class="icon" (click)="closePhoto()" aria-label="Закрыть">×</button>
          <img [src]="photoUrl(opened()?.sourceFile ?? null)" [alt]="'Фото накладной № ' + (opened()?.number ?? '')" />
        </figure>
      </div>
    }
  `,
  styles: [`
    :host { display: block; min-width: 0; }
    .bar { display: flex; justify-content: space-between; gap: 12px; flex-wrap: wrap; margin-bottom: 8px; }
    .sub { color: var(--muted); font-size: 12px; line-height: 1.4; }

    .filters { display: flex; align-items: flex-end; gap: 10px; flex-wrap: wrap; margin: 12px 0; }
    .fld { display: flex; flex-direction: column; gap: 3px; font-size: 11px; color: var(--muted); }
    .fld input, .fld select { font: inherit; font-size: 12.5px; padding: 5px 7px; border: 1px solid var(--border); border-radius: 7px; background: var(--panel, #fff); color: var(--text); }
    .fld.grow { flex: 1 1 180px; }
    .seg { display: inline-flex; border: 1px solid var(--border); border-radius: 8px; overflow: hidden; }
    .seg-btn { border: 0; background: transparent; padding: 6px 10px; font: inherit; font-size: 12px; color: var(--muted); cursor: pointer; }
    .seg-btn.on { background: var(--accent-soft, #e6f0fa); color: var(--accent, #1f6fb2); font-weight: 600; }

    .kpis { display: grid; grid-template-columns: repeat(auto-fit, minmax(150px, 1fr)); gap: 10px; margin: 12px 0; }
    .kpi { border: 1px solid var(--border); border-radius: 10px; padding: 9px 11px; background: var(--panel, #fff); display: flex; flex-direction: column; gap: 1px; }
    .kpi span { color: var(--muted); font-size: 11px; }
    .kpi b { font-size: 18px; font-variant-numeric: tabular-nums; }
    .kpi small { color: var(--muted); font-size: 11px; }
    .kpi.warn b { color: #b45309; }

    .insights { display: grid; gap: 6px; margin: 10px 0 14px; }
    .insight { display: flex; align-items: center; gap: 8px; border: 1px solid var(--border); border-radius: 9px; padding: 6px 9px; font-size: 12px; background: var(--panel, #fff); }
    .insight .dot { width: 8px; height: 8px; border-radius: 50%; background: #94a3b8; flex: 0 0 auto; }
    .insight.warn .dot { background: #e8a33d; }
    .insight.risk .dot { background: #e11b22; }
    .insight .txt { flex: 1; }
    .mini { border: 1px solid var(--border); background: transparent; border-radius: 7px; font: inherit; font-size: 11.5px; padding: 3px 8px; cursor: pointer; color: var(--accent, #1f6fb2); }

    .table-wrap { padding: 0; overflow-x: auto; }
    .trow { min-width: 860px; }
    .trow { display: grid; grid-template-columns: minmax(180px, 1.4fr) minmax(120px, 1fr) 110px 120px 60px 90px 60px 80px; gap: 8px; align-items: center; padding: 8px 12px; border: 0; border-bottom: 1px solid var(--border); background: transparent; text-align: left; font: inherit; font-size: 12.5px; width: 100%; }
    button.trow { cursor: pointer; }
    button.trow:hover { background: #f7f9fc; }
    .thead { color: var(--muted); font-size: 11px; text-transform: uppercase; letter-spacing: .03em; background: #f6f8fb; }
    .num { text-align: right; font-variant-numeric: tabular-nums; }
    .name b { overflow-wrap: anywhere; }
    .own { font-style: normal; font-size: 10.5px; padding: 1px 6px; border-radius: 999px; background: #eef2ff; color: #4f46e5; margin-left: 6px; }
    .badge-warn { font-style: normal; font-size: 10.5px; padding: 1px 6px; border-radius: 999px; background: #fdf1dc; color: #a16207; margin-left: 6px; }
    .cats { color: var(--muted); overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
    .share { position: relative; display: flex; justify-content: flex-end; align-items: center; z-index: 0; }
    .share-bar { position: absolute; left: 0; top: 6px; bottom: 6px; background: var(--accent-soft, #e6f0fa); border-radius: 4px; z-index: 0; }
    .share-num { position: relative; z-index: 1; }
    .stale { color: #b45309; }
    .up { color: #b42318; }
    .down { color: #067647; }
    .trend-up { color: #067647; }
    .trend-down { color: #b42318; }

    .drawer-backdrop, .invoice-backdrop, .photo-overlay { position: fixed; inset: 0; background: rgba(15, 23, 42, .35); z-index: 40; }
    .drawer { position: fixed; top: 0; right: 0; bottom: 0; width: min(520px, 100vw); z-index: 41; overflow-y: auto; border-radius: 0; padding: 14px 16px 24px; margin: 0; }
    .drawer-head { display: flex; justify-content: space-between; gap: 10px; align-items: flex-start; }
    .drawer-head h2 { margin: 2px 0 2px; font-size: 18px; }
    .kicker { color: var(--muted); font-size: 11px; text-transform: uppercase; letter-spacing: .04em; }
    .icon { border: 1px solid var(--border); background: transparent; border-radius: 8px; width: 30px; height: 30px; font-size: 18px; line-height: 1; cursor: pointer; color: var(--text); }
    .drawer-kpis { display: grid; grid-template-columns: repeat(5, minmax(0, 1fr)); gap: 6px; margin: 12px 0; }
    .drawer-kpis div { border: 1px solid var(--border); border-radius: 8px; padding: 6px 7px; display: flex; flex-direction: column; }
    .drawer-kpis span { color: var(--muted); font-size: 10px; }
    .drawer-kpis b { font-size: 12.5px; font-variant-numeric: tabular-nums; }
    .dtabs { display: flex; gap: 4px; border-bottom: 1px solid var(--border); margin-bottom: 10px; flex-wrap: wrap; }
    .dtab { border: 0; background: transparent; padding: 7px 9px; font: inherit; font-size: 12.5px; color: var(--muted); cursor: pointer; border-bottom: 2px solid transparent; }
    .dtab.on { color: var(--text); font-weight: 600; border-bottom-color: var(--accent, #1f6fb2); }
    .sec { margin: 12px 0; }
    .sec h3 { margin: 0 0 8px; font-size: 13px; }
    .sec h3 small { color: var(--muted); font-weight: 400; }
    .spark { width: 100%; height: 64px; }
    .spark polyline { fill: none; stroke: var(--accent, #1f6fb2); stroke-width: 2; }
    .spark-labels { display: flex; justify-content: space-between; color: var(--muted); font-size: 9.5px; }
    .facts { display: flex; gap: 14px; flex-wrap: wrap; font-size: 12px; color: var(--muted); }
    .facts.col { flex-direction: column; gap: 4px; }
    .facts b { color: var(--text); font-variant-numeric: tabular-nums; }
    .req-grid { display: grid; grid-template-columns: 1fr 1fr; gap: 6px 12px; font-size: 12px; }
    .req-grid span { color: var(--muted); display: block; font-size: 10.5px; }
    .req-grid b { font-weight: 500; overflow-wrap: anywhere; }
    .miss { color: #b45309; }
    .mat-row, .price-row { display: grid; grid-template-columns: minmax(0, 1fr) auto auto; gap: 8px; padding: 5px 0; border-bottom: 1px dashed var(--border); font-size: 12.5px; }
    .price-row, .price-head { display: grid; grid-template-columns: minmax(0, 1fr) 80px 96px 64px; align-items: baseline; }
    .price-head { color: var(--muted); font-size: 11px; text-transform: uppercase; padding-bottom: 4px; border-bottom: 1px solid var(--border); }
    .mat-name small { display: block; color: var(--muted); font-size: 10.5px; }
    .doc-row2 { display: grid; grid-template-columns: minmax(0, 1.2fr) 78px 90px 78px; gap: 8px; align-items: center; padding: 5px 0; border-bottom: 1px dashed var(--border); font-size: 12.5px; width: 100%; background: transparent; border-left: 0; border-right: 0; border-top: 0; text-align: left; }
    .btn-row { cursor: pointer; font: inherit; }
    .btn-row:hover { background: #f7f9fc; }
    .chip { font-size: 10.5px; padding: 1px 6px; border-radius: 999px; background: #ecfdf3; color: #067647; text-align: center; }
    .chip.rev { background: #fef3f2; color: #b42318; }
    .chip.photo { background: #eef2ff; color: #4f46e5; }
    .chk { display: flex; align-items: center; gap: 6px; font-size: 12px; color: var(--muted); padding-bottom: 5px; }
    .cmp-thead, .trow.cmp { grid-template-columns: minmax(180px, 1.7fr) 64px 200px 110px 120px 24px; }
    .trow.cmp { min-width: 760px; }
    .trow.cmp .name small { display: block; color: var(--muted); font-size: 10.5px; }
    .best-cell small {
      display: block; font-weight: 400; color: var(--muted); font-size: 10.5px;
      max-width: 190px; margin-left: auto; overflow: hidden; text-overflow: ellipsis; white-space: nowrap;
    }
    .chev { text-align: center; color: var(--muted); }
    .offers { padding: 6px 12px 10px; background: #fbfcfe; border-bottom: 1px solid var(--border); }
    .off-head, .off-row { display: grid; grid-template-columns: minmax(140px, 1.4fr) 84px 190px 110px 92px; gap: 8px; font-size: 12px; padding: 4px 0; }
    .off-head { color: var(--muted); font-size: 10.5px; text-transform: uppercase; }
    .off-row { border-top: 1px dashed var(--border); }
    .off-row.best { color: #067647; font-weight: 600; }

    .coverage { height: 8px; border-radius: 999px; background: var(--border); overflow: hidden; margin-top: 8px; }
    .coverage-bar { height: 100%; background: var(--accent, #1f6fb2); }

    .invoice-modal { position: fixed; inset: 6vh 8vw; z-index: 42; overflow-y: auto; margin: 0; padding: 16px 18px 22px; background: var(--panel, #fff); }
    .inv-head2 { display: flex; justify-content: space-between; gap: 10px; align-items: flex-start; }
    .inv-head2 h2 { margin: 2px 0; font-size: 18px; }
    .inv-actions { display: flex; gap: 6px; align-items: center; }
    .inv-parties { display: grid; grid-template-columns: 1fr 1fr; gap: 14px; margin: 12px 0; font-size: 12px; }
    .inv-parties span { display: block; color: var(--muted); font-size: 10.5px; }
    .inv-parties small { display: block; color: var(--muted); }
    .inv-table { display: flex; flex-direction: column; }
    .inv-tr { display: grid; grid-template-columns: minmax(0, 1fr) 130px 110px; gap: 8px; padding: 6px 0; border-bottom: 1px solid var(--border); font-size: 12.5px; }
    .inv-tr.th { color: var(--muted); font-size: 10.5px; text-transform: uppercase; }
    .inv-tr small { display: block; color: var(--muted); font-size: 10.5px; }
    .inv-totals { display: flex; justify-content: flex-end; gap: 16px; margin-top: 12px; font-size: 12.5px; color: var(--muted); }
    .inv-totals b { color: var(--text); font-variant-numeric: tabular-nums; }
    .grand b { font-size: 15px; }

    .photo-overlay { display: flex; align-items: center; justify-content: center; z-index: 45; }
    .photo-card { position: relative; max-width: 92vw; max-height: 92vh; background: #fff; border-radius: 10px; padding: 8px; margin: 0; }
    .photo-card img { max-width: 100%; max-height: 86vh; display: block; border-radius: 6px; }
    .photo-card .icon { position: absolute; top: 10px; right: 10px; background: #fff; }
    .mono { font-variant-numeric: tabular-nums; }
    button:focus-visible, .seg-btn:focus-visible, .dtab:focus-visible, input:focus-visible, select:focus-visible {
      outline: 2px solid var(--accent); outline-offset: 2px;
    }

    @media (max-width: 1250px) {
      .trow { grid-template-columns: minmax(150px, 1.3fr) minmax(90px, 1fr) 92px 92px 46px 82px 46px 60px; min-width: 0; }
    }
    @media (max-width: 900px) {
      .trow { grid-template-columns: minmax(150px, 1.4fr) 90px 70px 60px; }
      .trow .cats, .trow .last, .trow .share, .thead span:nth-child(2) { display: none; }
      .trow > :nth-child(8) { display: none; }
      .drawer-kpis { grid-template-columns: repeat(2, 1fr); }
      .invoice-modal { inset: 2vh 2vw; }
      .req-grid { grid-template-columns: 1fr; }
      .trow.cmp { grid-template-columns: minmax(140px, 1.5fr) 46px 150px 84px 70px 20px; min-width: 640px; }
    }
  `],
})
export class SuppliersComponent {
  private readonly api = inject(ApiService);

  readonly kinds: { id: 'all' | SupplierKind; label: string }[] = [
    { id: 'all', label: 'Все' },
    { id: 'external', label: 'Внешние' },
    { id: 'own', label: 'Свои точки' },
  ];
  readonly presets = [
    { days: 30, label: 'месяц' },
    { days: 90, label: 'квартал' },
    { days: 365, label: 'год' },
  ];
  readonly drawerTabs: { id: DrawerTab; label: string }[] = [
    { id: 'overview', label: 'Обзор' },
    { id: 'docs', label: 'Документы' },
    { id: 'prices', label: 'Цены' },
    { id: 'dict', label: 'Словарь' },
  ];

  readonly to = signal(todayIso());
  readonly from = signal(minusDays(todayIso(), 365));
  readonly kind = signal<'all' | SupplierKind>('all');
  readonly activity = signal<Activity>('all');
  readonly sort = signal<SortKey>('net');
  readonly search = signal('');

  readonly data = signal<SupplierAnalytics | null>(null);
  readonly loading = signal(true);
  readonly error = signal('');
  readonly selectedName = signal<string | null>(null);
  readonly drawerTab = signal<DrawerTab>('overview');

  readonly view = signal<'cabinet' | 'prices'>('cabinet');
  readonly cmp = signal<SupplierPriceCompare | null>(null);
  readonly cmpLoading = signal(false);
  readonly cmpError = signal('');
  readonly cmpCategory = signal('');
  readonly cmpSearch = signal('');
  readonly cmpGapOnly = signal(true);
  readonly cmpExpanded = signal<number | null>(null);

  readonly opened = signal<SupplierInvoiceDetail | null>(null);
  readonly photoOpen = signal(false);

  readonly selected = computed<SupplierAnalyticsRow | null>(() => {
    const d = this.data();
    const name = this.selectedName();
    return d && name ? d.rows.find((r) => r.name === name) ?? null : null;
  });
  readonly monthLabels = computed(() => this.data()?.monthLabels ?? []);

  readonly cmpRows = computed(() => {
    const c = this.cmp();
    if (!c) return [];
    const q = this.cmpSearch().trim().toLowerCase();
    return c.rows.filter((r) => {
      if (this.cmpGapOnly() && !(r.overspend > 0)) return false;
      if (!q) return true;
      return r.name.toLowerCase().includes(q) || r.category.toLowerCase().includes(q) || r.offers.some((o) => o.supplier.toLowerCase().includes(q));
    });
  });
  readonly cmpSupplierCount = computed(() => {
    const set = new Set<string>();
    for (const r of this.cmpRows()) for (const o of r.offers) set.add(o.supplier);
    return set.size;
  });
  readonly cmpSavings = computed(() => this.cmpRows().reduce((a, r) => a + r.overspend, 0));

  readonly rows = computed<SupplierAnalyticsRow[]>(() => {
    const d = this.data();
    if (!d) return [];
    const q = this.search().trim().toLowerCase();
    const byActivity = d.rows.filter((r) => {
      switch (this.activity()) {
        case 'active': return r.docs > 0 && (r.daysSince ?? 999) <= 90;
        case 'silent': return r.docs > 0 && (r.daysSince ?? 0) > 30;
        case 'idle': return r.docs === 0;
        default: return true;
      }
    });
    const filtered = q
      ? byActivity.filter((r) => r.name.toLowerCase().includes(q) || r.categories.some((c) => c.toLowerCase().includes(q)))
      : byActivity;
    const sort = this.sort();
    return [...filtered].sort((a, b) => {
      if (sort === 'name') return a.name.localeCompare(b.name, 'ru');
      if (sort === 'docs') return b.docs - a.docs;
      if (sort === 'days') return (a.daysSince ?? 9999) - (b.daysSince ?? 9999);
      return b.net - a.net;
    });
  });

  constructor() {
    this.load();
  }

  private load(): void {
    this.loading.set(true);
    this.error.set('');
    this.api.supplierAnalytics$({ from: this.from(), to: this.to(), kind: this.kind() }).subscribe({
      next: (d) => {
        this.data.set(d);
        this.loading.set(false);
        const name = this.selectedName();
        if (name && !d.rows.some((r) => r.name === name)) this.selectedName.set(null);
      },
      error: () => {
        this.loading.set(false);
        this.error.set('Не удалось загрузить аналитику поставщиков.');
      },
    });
  }

  setKind(k: 'all' | SupplierKind): void {
    this.kind.set(k);
    this.load();
  }

  setFrom(e: Event): void {
    this.from.set((e.target as HTMLInputElement).value);
    this.load();
    if (this.view() === 'prices') this.loadCompare();
  }

  setTo(e: Event): void {
    this.to.set((e.target as HTMLInputElement).value);
    this.load();
    if (this.view() === 'prices') this.loadCompare();
  }

  preset(days: number): void {
    this.to.set(todayIso());
    this.from.set(minusDays(todayIso(), days));
    this.load();
  }

  setActivity(e: Event): void {
    const v = (e.target as HTMLSelectElement).value as Activity;
    this.activity.set(['all', 'active', 'silent', 'idle'].includes(v) ? v : 'all');
  }

  setSort(e: Event): void {
    const v = (e.target as HTMLSelectElement).value as SortKey;
    this.sort.set(['net', 'docs', 'days', 'name'].includes(v) ? v : 'net');
  }

  setSearch(e: Event): void {
    this.search.set((e.target as HTMLInputElement).value);
  }

  setView(v: 'cabinet' | 'prices'): void {
    this.view.set(v);
    if (v === 'prices') this.loadCompare();
  }

  private loadCompare(): void {
    this.cmpLoading.set(true);
    this.cmpError.set('');
    this.api.supplierPriceCompare$({ from: this.from(), to: this.to(), category: this.cmpCategory() || null }).subscribe({
      next: (c) => {
        this.cmp.set(c);
        this.cmpLoading.set(false);
        if (this.cmpExpanded() != null && !c.rows.some((r) => r.materialId === this.cmpExpanded())) this.cmpExpanded.set(null);
      },
      error: () => {
        this.cmpLoading.set(false);
        this.cmpError.set('Не удалось посчитать сравнение цен.');
      },
    });
  }

  setCmpCategory(e: Event): void {
    this.cmpCategory.set((e.target as HTMLSelectElement).value);
    this.loadCompare();
  }

  setCmpSearch(e: Event): void {
    this.cmpSearch.set((e.target as HTMLInputElement).value);
  }

  setGapOnly(e: Event): void {
    this.cmpGapOnly.set((e.target as HTMLInputElement).checked);
  }

  toggleCmp(id: number): void {
    this.cmpExpanded.set(this.cmpExpanded() === id ? null : id);
  }

  openSupplier(name: string): void {
    this.selectedName.set(name);
    this.drawerTab.set('overview');
  }

  closeDrawer(): void {
    this.selectedName.set(null);
  }

  onEscape(): void {
    if (this.photoOpen()) { this.closePhoto(); return; }
    if (this.opened()) { this.closeInvoice(); return; }
    if (this.selectedName()) this.closeDrawer();
  }

  openInvoice(id: number): void {
    this.api.supplierInvoice$(id).subscribe({
      next: (detail) => {
        this.photoOpen.set(false);
        this.opened.set(detail);
      },
      error: () => this.error.set('Не удалось загрузить накладную.'),
    });
  }

  closeInvoice(): void {
    this.photoOpen.set(false);
    this.opened.set(null);
  }

  openPhoto(): void {
    this.photoOpen.set(true);
  }

  closePhoto(): void {
    this.photoOpen.set(false);
  }

  photoUrl(file: string | null): string {
    return file ? `/invoices/${file}` : '';
  }

  coveragePct(r: SupplierAnalyticsRow): number {
    return r.materials > 0 ? Math.min(100, Math.round((r.dictionary.matchedMaterials / r.materials) * 100)) : 0;
  }

  spark(values: number[], w = 320, h = 60): string {
    if (!values.length) return '';
    const max = Math.max(...values, 1);
    const step = values.length > 1 ? w / (values.length - 1) : w;
    return values.map((v, i) => `${Math.round(i * step)},${Math.round(h - (v / max) * (h - 4))}`).join(' ');
  }

  private readonly moneyFmt = new Intl.NumberFormat('sr-RS', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
  private readonly qtyFmt = new Intl.NumberFormat('sr-RS', { maximumFractionDigits: 2 });

  money(n: number | null): string {
    return n == null ? '—' : `${this.moneyFmt.format(n)} RSD`;
  }

  moneyShort(n: number | null): string {
    if (n == null) return '—';
    if (Math.abs(n) >= 1_000_000) return `${(n / 1_000_000).toFixed(2).replace('.', ',')} млн`;
    if (Math.abs(n) >= 10_000) return `${Math.round(n / 1000)} тыс.`;
    return `${this.moneyFmt.format(n)}`;
  }

  dmy(iso: string): string {
    const [y, m, d] = iso.split('-');
    return `${d}.${m}.${y}`;
  }

  qty(n: number): string {
    return this.qtyFmt.format(n);
  }

  unitLabel(unit: 'KG' | 'KOM'): string {
    return unit === 'KG' ? 'кг' : 'шт';
  }

  insightsTitle(i: SupplierAnalyticsInsight): string {
    return i.text;
  }
}
