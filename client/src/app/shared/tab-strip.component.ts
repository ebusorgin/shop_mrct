import { ChangeDetectionStrategy, Component, ElementRef, computed, effect, input, output, viewChild } from '@angular/core';

/** Одна вкладка верхнего меню раздела. */
export interface TabItem {
  id: string;
  label: string;
  /** Эмодзи-иконка перед названием. */
  icon?: string;
  /** Заголовок группы в режиме переноса; соседние вкладки с одной группой слипаются. */
  group?: string;
  /** Полный текст подсказки для короткой подписи. */
  hint?: string;
  /** id кнопки и панели — для aria-связки вкладки с контентом. */
  buttonId?: string;
  panelId?: string;
}

/**
 * Верхние вкладки раздела — общий элемент для страниц с несколькими панелями
 * (Настройки, Склад, Отчёты).
 *
 * По умолчанию — одна линия «браузерных» вкладок, активных не больше пяти:
 * такая полоса приклеивается к панели снизу и держит этот смысл только пока
 * влезает целиком.
 *
 * `wrap` — режим для разделов, которые в одну линию не помещаются: вкладки
 * становятся пилюлями и переносятся по группам, поэтому ни один раздел не
 * уезжает за край экрана и не остаётся недостижимым без прокрутки.
 */
@Component({
  selector: 'app-tab-strip',
  standalone: true,
  changeDetection: ChangeDetectionStrategy.OnPush,
  styles: [`
    :host { display: block; }
    .tab-strip { display: flex; align-items: flex-end; gap: 2px; overflow-x: auto; padding: 0 4px 1px;
      box-shadow: inset 0 -1px 0 var(--border); scrollbar-width: none; }
    .tab-strip::-webkit-scrollbar { display: none; }
    .tab-strip button { display: inline-flex; align-items: center; gap: 7px; flex: 0 0 auto; min-height: 40px;
      margin-bottom: -1px; padding: 0 16px; border: 1px solid transparent; border-radius: 11px 11px 0 0;
      background: transparent; color: var(--muted); font: inherit; font-size: 13px; font-weight: 600;
      white-space: nowrap; cursor: pointer;
      transition: background .15s ease, color .15s ease, border-color .15s ease; }
    .tab-strip button:hover { background: var(--bg); color: var(--text); }
    .tab-strip button:focus-visible { outline: 3px solid color-mix(in srgb, var(--brand-blue-dark) 30%, transparent); outline-offset: -3px; }
    .tab-strip button.on { background: var(--panel); border-color: var(--border); border-bottom-color: var(--panel); color: var(--text); }

    /* Режим переноса: пилюли по группам вместо одной уезжающей за экран линии. */
    .grp { display: contents; }
    .tab-strip.wrap { flex-wrap: wrap; align-items: center; gap: 7px 13px; overflow: visible;
      padding: 2px 2px 10px; box-shadow: none; }
    .tab-strip.wrap .grp { display: flex; align-items: center; flex-wrap: wrap; gap: 5px; min-width: 0; }
    .tab-strip.wrap .grp + .grp { padding-left: 13px; border-left: 1px solid var(--border); }
    .tab-strip.wrap .grp-label { color: var(--muted); font-size: 9.5px; font-weight: 700;
      letter-spacing: .07em; text-transform: uppercase; white-space: nowrap; }
    .tab-strip.wrap button { min-height: 30px; margin-bottom: 0; padding: 0 11px; gap: 6px;
      border: 1px solid var(--border); border-radius: 999px; background: var(--panel); color: var(--muted); font-size: 12px; }
    .tab-strip.wrap button:hover { background: var(--accent-soft); border-color: color-mix(in srgb, var(--brand-blue) 45%, var(--border)); color: var(--brand-blue-dark); }
    .tab-strip.wrap button.on { background: var(--brand-blue-dark); border-color: var(--brand-blue-dark);
      border-bottom-color: var(--brand-blue-dark); color: #fff; box-shadow: 0 2px 6px rgba(0, 102, 153, .22); }

    @media (max-width: 700px) {
      .tab-strip button { padding: 0 10px; font-size: 12px; }
      .tab-strip.wrap { gap: 6px 10px; }
      /* На телефоне полоса не должна съедать экран: группы остаются порядком, но без подписей. */
      .tab-strip.wrap .grp-label { display: none; }
      .tab-strip.wrap .grp + .grp { border-left: 0; padding-left: 0; }
      .tab-strip.wrap button { padding: 0 10px; font-size: 12px; }
    }
  `],
  template: `
    <div #strip class="tab-strip" [class.wrap]="wrap()" role="tablist" [attr.aria-label]="ariaLabel() || null">
      @for (g of groups(); track g.label) {
        <div class="grp">
          @if (g.label) { <span class="grp-label">{{ g.label }}</span> }
          @for (t of g.tabs; track t.id) {
            <button type="button" role="tab" [attr.id]="t.buttonId || null" [attr.aria-controls]="t.panelId || null"
                    [attr.data-tab-id]="t.id" [attr.title]="t.hint || null"
                    [class.on]="active() === t.id" [attr.aria-selected]="active() === t.id"
                    (click)="choose(t, $event)">
              @if (t.icon) { <span>{{ t.icon }}</span> }
              <span>{{ t.label }}</span>
            </button>
          }
        </div>
      }
    </div>
  `,
})
export class TabStripComponent {
  tabs = input.required<TabItem[]>();
  active = input.required<string>();
  ariaLabel = input('');
  /** Переносить вкладки по группам вместо одной горизонтальной линии. */
  wrap = input(false);

  pick = output<string>();

  /** Соседние вкладки одной группы; пустая строка — без заголовка. */
  readonly groups = computed<{ label: string; tabs: TabItem[] }[]>(() => {
    const out: { label: string; tabs: TabItem[] }[] = [];
    for (const tab of this.tabs()) {
      const label = tab.group ?? '';
      const last = out[out.length - 1];
      if (last && last.label === label) last.tabs.push(tab);
      else out.push({ label, tabs: [tab] });
    }
    return out;
  });

  private readonly strip = viewChild<ElementRef<HTMLDivElement>>('strip');

  constructor() {
    // При прямом переходе (ссылка, перезагрузка) активная вкладка может быть за краем —
    // подводим её в видимую зону самой полосы, не прокручивая страницу.
    effect(() => {
      const active = this.active();
      const strip = this.strip()?.nativeElement;
      if (!strip) return;
      // Ждём раскладку: до неё scrollWidth ещё равен clientWidth и прокрутка не сработает.
      requestAnimationFrame(() => {
        const btn = Array.from(strip.querySelectorAll<HTMLElement>('button')).find(
          (b) => b.dataset['tabId'] === active
        );
        if (!btn) return;
        const stripRect = strip.getBoundingClientRect();
        const btnRect = btn.getBoundingClientRect();
        if (btnRect.left < stripRect.left) {
          strip.scrollLeft -= stripRect.left - btnRect.left + 4;
        } else if (btnRect.right > stripRect.right) {
          strip.scrollLeft += btnRect.right - stripRect.right + 4;
        }
      });
    });
  }

  choose(tab: TabItem, event: Event): void {
    this.pick.emit(tab.id);
    // на узком экране дальние вкладки за краем — подтягиваем выбранную в видимую зону
    (event.currentTarget as HTMLElement).scrollIntoView({ block: 'nearest', inline: 'nearest' });
  }
}
