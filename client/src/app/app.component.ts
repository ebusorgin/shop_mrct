import { ChangeDetectionStrategy, Component, DestroyRef, effect, inject, signal } from '@angular/core';
import { NavigationEnd, Router, RouterOutlet } from '@angular/router';
import { takeUntilDestroyed } from '@angular/core/rxjs-interop';
import { interval, startWith, switchMap } from 'rxjs';
import { TranslatePipe, TranslateDirective } from '@ngx-translate/core';
import { AuthService } from './core/auth.service';
import { LangService, AppLang } from './core/lang.service';
import { ApiService } from './core/api.service';
import { PushService } from './core/push.service';
import { ToastService } from './core/toast.service';
import { NotificationsResponse } from './core/models';
import { setCurrencySymbol } from './core/currency';
import { ToastComponent } from './shared/toast.component';
import { isPilot } from './core/environment';

@Component({
  selector: 'app-root',
  standalone: true,
  imports: [RouterOutlet, ToastComponent, TranslatePipe],
  changeDetection: ChangeDetectionStrategy.OnPush,
  template: `
    @if (pilot) { <div class="pilot-badge">ТЕСТ · Учебные данные</div> }
    @if (auth.user(); as u) {
      <div class="shell">
        <header class="topbar">
          <button type="button" class="burger" aria-label="Меню" (click)="menu.set(true)">☰</button>
          <span class="tb-logo"><span class="wm-mix">mix</span> <span class="wm-markt">markt</span></span>
        </header>
        @if (menu()) { <div class="scrim" (click)="menu.set(false)"></div> }
        <nav class="sidebar" [class.open]="menu()" [class.collapsed]="collapsed()">
          <div class="side-head">
            <div class="logo"><span class="wm-mix">mix</span> <span class="wm-markt">markt</span><small>CRM учёта продукции</small></div>
            <button type="button" class="side-toggle" (click)="toggleSidebar()"
                    [attr.aria-label]="collapsed() ? 'Развернуть меню' : 'Свернуть меню'"
                    [title]="collapsed() ? 'Развернуть меню' : 'Свернуть меню'">
              {{ collapsed() ? '»' : '«' }}
            </button>
          </div>
          <button type="button" class="side-close" aria-label="Закрыть меню" (click)="menu.set(false)">✕</button>
          @if (auth.isStoreUser()) {
            <!-- магазинный сотрудник видит только свою точку и заказ продукции -->
            <a href="#" class="nav-link" [class.active]="isActive('store') && !isActive('store/orders') && !isActive('store/history')" [title]="'nav.myStore' | translate" (click)="go($event, 'store')">🏪 <span>{{ 'nav.myStore' | translate }}</span></a>
            <a href="#" class="nav-link" [class.active]="isActive('store/orders')" [title]="'nav.storeOrders' | translate" (click)="go($event, 'store/orders')">🧾 <span>{{ 'nav.storeOrders' | translate }}</span></a>
            <a href="#" class="nav-link" [class.active]="isActive('store/history')" [title]="'nav.storeHistory' | translate" (click)="go($event, 'store/history')">📜 <span>{{ 'nav.storeHistory' | translate }}</span></a>
          } @else {
            @for (g of navGroups; track g.titleKey) {
              @if (g.titleKey) { <div class="side-group">{{ g.titleKey | translate }}</div> }
              @for (r of g.items; track r.labelKey) {
                @if (!r.admin || auth.isAdmin()) {
                  <a href="#" class="nav-link" [class.active]="isActive(r.path, r.qp, r.also)"
                     [title]="r.labelKey | translate"
                     (click)="go($event, r.path, r.qp)">{{ r.icon }} <span>{{ r.labelKey | translate }}</span></a>
                }
              }
            }
          }
          <div class="side-foot">
            @if (!auth.isStoreUser()) {
              <a href="#" class="nav-link side-bell" [title]="'nav.sheetChanges' | translate"
                 [class.active]="isActive('sheet-changes')" (click)="go($event, 'sheet-changes')">
                🔔 <span>{{ 'nav.sheetChanges' | translate }}</span>
                @if (unread() > 0) { <em class="unread-pill">{{ unread() }}</em> }
              </a>
              @if (push.supported && !push.subscribed()) {
                <button type="button" class="side-push" [disabled]="push.busy()" (click)="enablePush()"
                        [title]="push.permission() === 'denied'
                          ? 'Разрешите уведомления в настройках браузера для этого сайта'
                          : 'Включить всплывающие уведомления со звуком'">
                  {{ push.permission() === 'denied' ? '🔕 Уведомления запрещены' : '🔔 Включить уведомления' }}
                </button>
              }
            }
            <div class="side-user">{{ u.fullName || u.login }}{{ u.storeName ? ' · ' + u.storeName : (u.isAdmin ? ' · админ' : '') }}</div>
            <div class="side-actions">
              <button type="button" class="side-btn" [title]="'nav.logout' | translate" (click)="logout()">{{ 'nav.logout' | translate }}</button>
            </div>
            <!-- Переключатель языка -->
            <div class="lang-switcher">
              @for (lang of langs; track lang) {
                <button type="button" class="lang-btn" [class.active]="langSvc.currentLang() === lang" (click)="langSvc.setLang(lang)">
                  {{ lang.toUpperCase() }}
                </button>
              }
            </div>
          </div>
        </nav>
        <main class="main">
          <router-outlet />
        </main>
      </div>
    } @else {
      <router-outlet />
    }

    <!-- всплывающая плашка уведомления (справа сверху, 2 сек) -->
    <app-toast />
  `,
  styles: [`
    .pilot-badge { position: fixed; bottom: 0; left: 50%; transform: translateX(-50%); z-index: 9999;
      padding: 3px 14px; border-radius: 8px 8px 0 0; background: #ffe298; color: #533300;
      font: 700 12px/18px system-ui, sans-serif; white-space: nowrap; pointer-events: none; }
    @media print { .pilot-badge { display: block; position: static; transform: none; } }
    .unread-pill { margin-left: auto; font-style: normal; font-size: 11px; font-weight: 700;
      background: var(--brand-yellow); color: #3b2f00; border-radius: 999px; padding: 1px 7px; }
    .side-push { width: 100%; margin-top: 6px; padding: 6px 8px; font-size: 12px; text-align: left;
      border: 1px dashed rgba(255,255,255,.35); border-radius: 7px; background: transparent;
      color: inherit; cursor: pointer; opacity: .9; }
    .side-push:hover:not(:disabled) { opacity: 1; background: rgba(255,255,255,.12); }
    .side-push:disabled { cursor: wait; opacity: .6; }
    .lang-switcher { display: flex; gap: 4px; padding: 8px 0 0; }
    .lang-btn { padding: 2px 7px; font-size: 11px; border: 1px solid rgba(255,255,255,.3);
      border-radius: 4px; background: transparent; color: inherit; cursor: pointer; opacity: .7; }
    .lang-btn.active { opacity: 1; background: rgba(255,255,255,.18); border-color: rgba(255,255,255,.6); font-weight: 700; }
    .lang-btn:hover:not(.active) { opacity: .9; }
  `],
})
export class AppComponent {
  readonly pilot = isPilot;
  auth = inject(AuthService);
  langSvc = inject(LangService);
  push = inject(PushService);
  private toast = inject(ToastService);
  private router = inject(Router);
  private destroyRef = inject(DestroyRef);
  private api = inject(ApiService);

  readonly langs: AppLang[] = ['ru', 'en', 'sr'];
  /** Непрочитанные уведомления офиса (изменения таблицы и пр.). */
  readonly unread = signal(0);
  private unreadReady = false;
  private lastUnread = 0;

  constructor() {
    effect(() => {
      document.documentElement.classList.toggle('menu-lock', this.menu());
    });
    // Значок валюты из настроек: по умолчанию динар, после входа подтягиваем сохранённый.
    effect(() => {
      if (!this.auth.user()) return;
      this.api.loadCurrency$().pipe(takeUntilDestroyed(this.destroyRef)).subscribe({
        next: (c) => setCurrencySymbol(c.symbol),
        error: () => undefined,
      });
    });
    // Офисный сотрудник: восстанавливаем push-подписку, если разрешение уже выдано.
    effect(() => {
      const user = this.auth.user();
      if (user && user.storeId == null) void this.push.refresh();
    });
    this.router.events
      .pipe(takeUntilDestroyed(this.destroyRef))
      .subscribe((e) => {
        if (e instanceof NavigationEnd) {
          this.currentUrl.set(e.urlAfterRedirects);
          this.refreshUnread();
        }
      });
    // опрос уведомлений: колокольчик в меню обновляется без перезагрузки
    interval(60000)
      .pipe(startWith(0), switchMap(() => this.api.notifications$()), takeUntilDestroyed(this.destroyRef))
      .subscribe({
        next: (r) => this.applyNotifications(r),
        error: () => undefined,
      });
  }

  menu = signal(false);
  currentUrl = signal(this.router.url);

  /** Свёрнутое левое меню: остаются только иконки, состояние помним в localStorage. */
  collapsed = signal(this.readCollapsed());

  private readCollapsed(): boolean {
    try {
      return localStorage.getItem('nav.collapsed') === '1';
    } catch {
      return false;
    }
  }

  toggleSidebar(): void {
    const next = !this.collapsed();
    this.collapsed.set(next);
    try {
      localStorage.setItem('nav.collapsed', next ? '1' : '0');
    } catch {
      /* приватный режим — просто живём без запоминания */
    }
  }

  navGroups: { titleKey: string; items: { path: string; qp?: Record<string, string>; icon: string; labelKey: string; admin?: boolean; also?: string[] }[] }[] = [
    { titleKey: '', items: [
      { path: '', icon: '📊', labelKey: 'nav.dashboard' },
      { path: 'reports', icon: '📈', labelKey: 'nav.reports' },
    ] },
    {
      titleKey: 'nav.groupOperations',
      items: [{ path: 'waybills', icon: '📥', labelKey: 'nav.waybills' }],
    },
    {
      titleKey: 'nav.groupStock',
      items: [
        { path: 'stock', icon: '🏬', labelKey: 'nav.stock' },
        { path: 'recipes', icon: '📖', labelKey: 'nav.recipes' },
        { path: 'orders', icon: '🧾', labelKey: 'nav.orders' },
      ],
    },
    {
      titleKey: 'nav.groupOther',
      items: [
        { path: 'suppliers', icon: '🚚', labelKey: 'nav.suppliers' },
        { path: 'sheet-changes', icon: '📝', labelKey: 'nav.sheetChanges' },
        { path: 'points', icon: '🏪', labelKey: 'nav.points' },
        { path: 'users', icon: '👤', labelKey: 'nav.users', admin: true },
        { path: 'settings', icon: '⚙️', labelKey: 'nav.settings', admin: true },
      ],
    },
  ];

  private refreshUnread(): void {
    if (!this.auth.user()) return;
    this.api.notifications$().pipe(takeUntilDestroyed(this.destroyRef)).subscribe({
      next: (r) => this.applyNotifications(r),
      error: () => undefined,
    });
  }

  private applyNotifications(r: NotificationsResponse): void {
    const previous = this.lastUnread;
    this.lastUnread = r.unread;
    this.unread.set(r.unread);
    if (!this.unreadReady) {
      this.unreadReady = true;
      this.push.markSeen(r.items[0]?.id);
      return;
    }
    if (r.unread > previous) this.push.notifyFallback(r.items[0]);
  }

  async enablePush(): Promise<void> {
    const result = await this.push.enable();
    if (result === 'ok') this.toast.show('Уведомления включены: будет звук и всплывающее окно', 'ok', 4000);
    else if (result === 'denied') this.toast.show('Браузер запретил уведомления — разрешите их в настройках сайта', 'warn', 5000);
    else if (result === 'unsupported') this.toast.show('Этот браузер не поддерживает push-уведомления', 'warn', 4500);
    else this.toast.show('Не удалось включить уведомления', 'err', 4000);
  }

  logout(): void {
    this.auth.logout$().subscribe(() => {
      this.menu.set(false);
      void this.router.navigateByUrl('/login');
    });
  }

  isActive(path: string, qp?: Record<string, string>, also?: string[]): boolean {
    const [p] = this.currentUrl().split('?');
    const wants = ['/' + path, ...(also ?? []).map((a) => '/' + a)];
    return wants.some((want) => p === want || p.startsWith(want + '/'));
  }

  go(ev: Event, path: string, qp?: Record<string, string>): void {
    ev.preventDefault();
    this.menu.set(false);
    void this.router.navigate(['/' + path], qp ? { queryParams: qp } : undefined);
  }
}
