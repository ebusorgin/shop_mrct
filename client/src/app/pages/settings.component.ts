import { ChangeDetectionStrategy, Component, DestroyRef, ElementRef, OnInit, computed, inject, signal, viewChild } from '@angular/core';
import { takeUntilDestroyed } from '@angular/core/rxjs-interop';
import { Subscription, finalize } from 'rxjs';
import { FormsModule } from '@angular/forms';
import { CommonModule } from '@angular/common';
import { TranslatePipe } from '@ngx-translate/core';
import { ApiService } from '../core/api.service';
import { DomSanitizer, SafeResourceUrl } from '@angular/platform-browser';
import { AppSettings, DeliveryRule, DocumentsSettings, FinishedExpirySettings, GoogleSheet, GptTestResult, LabelItem, OrderHistoryResult, OverheadSettings, PointCard, ProductCatalog, ProductionSettings, RawCategory } from '../core/models';
import { fmtMoney, fmtQty, httpErr, trim } from '../core/format';
import { CURRENCY_PRESETS, setCurrencySymbol } from '../core/currency';
import { packagingLabel } from '../core/packaging-label';
import { PasswordFormComponent } from '../shared/password-form.component';
import { PickOption } from '../shared/picker.component';
import { TabItem, TabStripComponent } from '../shared/tab-strip.component';
import { AuditComponent } from './audit.component';
import { QoderChatComponent } from './qoder-chat.component';
import { TareStockComponent } from '../shared/tare-stock.component';

interface DeliveryDay {
  date: string;
  number: number;
  label: string;
  weekend: boolean;
}

/** Всплывающее меню выбора магазинов у дня доставки. */
interface DeliveryStoresPopover {
  date: string;
  label: string;
  left: number;
  top: number;
  maxHeight: number;
}

/** Строка списка магазинов в меню доставки. */
interface StorePickRow {
  id: number;
  code: string;
  name: string;
  checked: boolean;
}

/** Фасовка карты для ручного сопоставления строк Google-таблицы. */
interface LinkPackaging {
  id: number;
  nodeName: string;
  title: string | null;
  qtyBase: number;
  available: boolean;
  price: number;
  unitCode: string;
  catalogName: string | null;
}

function calendarDate(date: Date): string {
  return `${String(date.getFullYear()).padStart(4, '0')}-${String(date.getMonth() + 1).padStart(2, '0')}-${String(date.getDate()).padStart(2, '0')}`;
}

/** Сдвиг календарной даты через UTC: без наложения поясов и перевода часов. */
function shiftCalendarDate(value: string, days: number): string {
  return /^\d{4}-\d{2}-\d{2}$/.test(value)
      ? new Date(Date.parse(`${value}T00:00:00Z`) + days * 86_400_000).toISOString().slice(0, 10)
      : value;
}

/** ISO-дата в подписи: 2026-11-14 → 14.11.2026. */
function isoDateLabel(value: string): string {
  const [year, month, day] = value.split('-');
  return `${day}.${month}.${year}`;
}

/** Разделы верхнего меню настроек. */
type SettingsTab = 'delivery' | 'currency' | 'production' | 'expiry' | 'labor' | 'overheads' | 'gpt' | 'qoder' | 'categories' | 'catalogs' | 'tare' | 'excel' | 'labels' | 'audit';

type ProductionFieldKey = Exclude<keyof ProductionSettings, 'accounts' | 'note'>;

/** Поля реквизитов производства: label — подпись, hint — куда значение попадает. */
const PRODUCTION_FIELDS: { key: ProductionFieldKey; label: string; hint: string; max: number; wide?: boolean }[] = [
  { key: 'name', label: 'Название', hint: 'Шапка отгрузки, поле «Продавец»', max: 120 },
  { key: 'legalName', label: 'Юридическое название', hint: 'Фактуры и договоры', max: 160 },
  { key: 'address', label: 'Юридический адрес', hint: 'По PIB — в справочнике поставщиков', max: 240 },
  { key: 'siteAddress', label: 'Адрес площадки', hint: 'Печатаем в Otpremnica вместо юридического', max: 240, wide: true },
  { key: 'pib', label: 'PIB', hint: '9 цифр, шапка отгрузки', max: 9 },
  { key: 'mb', label: 'MB', hint: '8 цифр, в отгрузке — MBR', max: 8 },
  { key: 'gln', label: 'GLN', hint: '13 цифр, если есть', max: 13 },
  { key: 'phone', label: 'Телефон', hint: '', max: 60 },
  { key: 'email', label: 'Почта', hint: '', max: 120 },
];

/** Тот же признак, что считает сервер: чем именно дата покрыта правилом. */
type RuleKind = 'week' | 'month' | 'both';

function ruleDayKind(date: string, weekdays: number[], monthDays: number[]): RuleKind | null {
  const day = new Date(`${date}T00:00:00Z`);
  const weekly = weekdays.includes(day.getUTCDay() || 7);
  const monthly = monthDays.includes(day.getUTCDate());
  if (weekly && monthly) return 'both';
  return weekly ? 'week' : monthly ? 'month' : null;
}

/** Совпадения правила ИЛИ за окно; прошлое отсечено, сегодня ещё считается. Только предпросмотр. */
function ruleMatches(from: string, to: string, weekdays: number[], monthDays: number[], today: string): { date: string; kind: RuleKind }[] {
  const out: { date: string; kind: RuleKind }[] = [];
  const end = Date.parse(`${to}T00:00:00Z`);
  for (let time = Date.parse(`${from}T00:00:00Z`); time <= end; time += 86_400_000) {
    const date = new Date(time).toISOString().slice(0, 10);
    const kind = date >= today ? ruleDayKind(date, weekdays, monthDays) : null;
    if (kind) out.push({ date, kind });
  }
  return out;
}
@Component({
  selector: 'app-settings',
  standalone: true,
  imports: [CommonModule, FormsModule, TranslatePipe, PasswordFormComponent, TabStripComponent, AuditComponent, QoderChatComponent, TareStockComponent],
  changeDetection: ChangeDetectionStrategy.OnPush,
  styles: [`
    .cat-badge { display:inline-flex; align-items:center; justify-content:center; width:26px; height:26px; border-radius:8px; margin-right:8px; font-size:15px; line-height:1; vertical-align:middle; }
    /* ---------- ручная сортировка строк (категории, каталоги) ---------- */
    tr.row-drag { cursor:grab; }
    tr.row-drag.dragging { opacity:.45; }
    tr.row-drag.drop-target td { border-top:2px solid var(--brand-blue-dark); }
    .drag-grip { width:26px; color:var(--muted); letter-spacing:-3px; user-select:none; white-space:nowrap; }
    .pc-icon { width:150px; }
    .pc-color { width:46px; height:34px; padding:2px; }
    /* ---------- блок «Доставки»: шапка, вкладки, календарь, правило ---------- */
    .delivery-head, .delivery-nav, .delivery-footer, .delivery-legend, .delivery-summary { display:flex; align-items:center; gap:12px; flex-wrap:wrap; }
    .delivery-head { justify-content:space-between; margin-bottom:18px; }
    .delivery-head h2 { font-size:19px; margin:0 0 6px; letter-spacing:-.02em; }
    .delivery-head p { margin:0; font-size:13px; color:var(--muted); }
    .delivery-summary { gap:8px; }
    .delivery-cutoff { display:flex; align-items:center; gap:12px; flex-wrap:wrap; margin:0 0 16px; padding:10px 12px; border:1px solid var(--border); border-radius:10px; background:var(--bg); }
    .delivery-cutoff-text { flex:1 1 320px; min-width:0; }
    .delivery-cutoff-text b { font-size:13px; }
    .delivery-cutoff-text span { display:block; color:var(--muted); font-size:12px; line-height:1.45; }
    .delivery-cutoff-field { display:flex; align-items:center; gap:6px; }
    .delivery-cutoff-field input { width:74px; text-align:right; font-variant-numeric:tabular-nums; }
    .delivery-cutoff-field span { color:var(--muted); font-size:12px; }
    .delivery-cutoff-err { color:var(--red); font-size:12px; }
    .delivery-cutoff-ok { color:var(--green); font-size:12px; }
    .delivery-tabs { margin:0 0 18px; padding:4px; gap:4px; border:1px solid var(--border); border-radius:12px; background:var(--bg); }
    .delivery-tabs button { flex:1 1 auto; min-height:38px; padding:0 14px; border:0; border-radius:8px; background:transparent; color:var(--muted); font-size:13px; }
    .delivery-tabs button.on { background:var(--brand-blue-dark); color:#fff; box-shadow:0 2px 6px rgba(0,102,153,.22); }
    .delivery-nav { margin-bottom:14px; gap:8px; }
    .delivery-nav .btn { min-height:38px; justify-content:center; }
    .delivery-arrow { width:38px; padding:6px; font-size:18px; }
    .delivery-range { margin-right:auto; font-size:13px; font-weight:600; color:var(--muted); }
    .delivery-months { display:grid; grid-template-columns:repeat(3, minmax(0, 1fr)); gap:20px; }
    .delivery-month { min-width:0; border:1px solid var(--border); border-radius:12px; background:var(--panel); padding:16px 12px; }
    .delivery-month-head { display:flex; align-items:center; justify-content:space-between; gap:8px; margin-bottom:14px; padding-bottom:10px; border-bottom:1px solid var(--border); }
    .delivery-month h3 { margin:0; font-size:15px; font-weight:700; text-transform:capitalize; }
    .delivery-month-head span { color:var(--muted); font-size:12px; font-variant-numeric:tabular-nums; white-space:nowrap; }
    .delivery-grid { display:grid; grid-template-columns:repeat(7, minmax(0, 1fr)); gap:4px; }
    .delivery-weekday { padding:0 0 10px; text-align:center; color:var(--muted); font-size:11px; font-weight:600; }
    .delivery-day { position:relative; min-width:0; height:40px; padding:0; border:1px solid transparent; border-radius:7px; background:transparent; color:var(--text); font:inherit; font-size:13px; font-variant-numeric:tabular-nums; cursor:pointer; transition:background .12s ease,border-color .12s ease; }
    .delivery-day.weekend { background:var(--bg); color:var(--muted); }
    .delivery-day:hover:not(:disabled) { border-color:var(--brand-blue-dark); }
    .delivery-day:hover:not(.rule):not(:disabled) { background:var(--accent-soft); }
    .delivery-day.today { border-color:var(--brand-blue-dark); font-weight:700; }
    .delivery-day.selected { background:var(--brand-blue-dark); color:white; font-weight:700; box-shadow:0 2px 5px rgba(15,23,42,.12); }
    .delivery-day.selected:hover:not(.rule):not(:disabled) { background:var(--brand-blue-dark); box-shadow:inset 0 0 0 2px var(--brand-yellow); }
    /* источники дня: ручная отметка, правило недели, правило месяца. Совпадения делят клетку полосами */
    .delivery-day.rule { font-weight:700; box-shadow:none; }
    .delivery-day.rule-week { border-color:var(--green); background:var(--green-soft); color:var(--green); }
    .delivery-day.rule-month { border-color:var(--amber); background:var(--amber-soft); color:var(--amber); }
    .delivery-day.rule-both { border-color:var(--green); color:var(--text); background:linear-gradient(135deg, var(--green-soft) 0 50%, var(--amber-soft) 50% 100%); box-shadow:inset 0 0 0 1px var(--amber); }
    .delivery-day.selected.rule { color:var(--text); }
    .delivery-day.selected.rule-week { background:linear-gradient(135deg, var(--accent-soft) 0 50%, var(--green-soft) 50% 100%); }
    .delivery-day.selected.rule-month { background:linear-gradient(135deg, var(--accent-soft) 0 50%, var(--amber-soft) 50% 100%); }
    .delivery-day.selected.rule-both { background:linear-gradient(135deg, var(--accent-soft) 0 33.4%, var(--green-soft) 33.4% 66.7%, var(--amber-soft) 66.7% 100%); box-shadow:none; }
    .delivery-day.selected.rule svg { color:var(--brand-blue-dark); }
    .delivery-day.rule:disabled { opacity:1; }
    .delivery-day svg { position:absolute; top:3px; right:3px; width:9px; height:9px; }
    .delivery-day:disabled { opacity:.45; cursor:wait; }
    .delivery-day.locked { opacity:.6; cursor:not-allowed; }
    .delivery-day.pending { background:var(--accent-soft); }
    .delivery-day:focus-visible, .delivery-nav .btn:focus-visible, .delivery-tabs button:focus-visible, .rule-chip:focus-visible { outline:3px solid var(--brand-blue-dark); outline-offset:2px; }
    .delivery-footer { justify-content:space-between; border-top:1px solid var(--border); margin-top:18px; padding-top:14px; font-size:12px; color:var(--muted); gap:14px; }
    .delivery-legend span { display:inline-flex; align-items:center; gap:6px; }
    .delivery-swatch { width:14px; height:14px; border-radius:4px; display:inline-block; }
    .delivery-swatch.selected { background:var(--brand-blue-dark); }
    .delivery-swatch.today { border:1px solid var(--brand-blue-dark); }
    .delivery-swatch.rule-week { border:1px solid var(--green); background:var(--green-soft); }
    .delivery-swatch.rule-month { border:1px solid var(--amber); background:var(--amber-soft); }
    .delivery-swatch.rule-both { border:1px solid var(--green); background:linear-gradient(135deg, var(--green-soft) 0 50%, var(--amber-soft) 50% 100%); box-shadow:inset 0 0 0 1px var(--amber); }
    .delivery-swatch.selected.rule-week { border:1px solid var(--brand-blue-dark); background:linear-gradient(135deg, var(--accent-soft) 0 50%, var(--green-soft) 50% 100%); }
    .delivery-swatch.selected.rule-both { border:1px solid var(--brand-blue-dark); background:linear-gradient(135deg, var(--accent-soft) 0 33.4%, var(--green-soft) 33.4% 66.7%, var(--amber-soft) 66.7% 100%); box-shadow:none; }
    .delivery-status { min-height:18px; text-align:right; }
    /* ---------- магазины доставки: бейдж на дне и всплывающее меню со списком ---------- */
    .delivery-cell { position:relative; min-width:0; }
    .delivery-cell .delivery-day { width:100%; }
    .day-stores-btn { position:absolute; right:2px; bottom:2px; display:inline-flex; align-items:center; gap:1px;
      height:13px; padding:0 3px; border:0; border-radius:7px; background:rgba(255,255,255,.9); color:var(--muted);
      font-size:8.5px; font-weight:700; line-height:1; cursor:pointer; box-shadow:0 0 0 1px var(--border); }
    .day-stores-btn:hover { color:var(--brand-blue-dark); box-shadow:0 0 0 1px var(--brand-blue-dark); }
    .day-stores-btn:focus-visible { outline:2px solid var(--brand-blue-dark); outline-offset:1px; }
    .day-stores-btn.limited { background:var(--amber-soft); color:#8a6508; box-shadow:0 0 0 1px var(--amber); }
    .stores-pop-backdrop { position:fixed; inset:0; z-index:60; }
    .stores-pop { position:fixed; z-index:61; width:300px; max-height:70vh; overflow:auto; padding:14px;
      border:1px solid var(--border); border-radius:12px; background:var(--panel); box-shadow:0 14px 38px rgba(15,23,42,.22); }
    .stores-pop-head { display:flex; align-items:center; justify-content:space-between; gap:10px; margin-bottom:6px; }
    .stores-pop-head b { font-size:14px; }
    .stores-pop-x { padding:2px 5px; border:0; border-radius:6px; background:transparent; color:var(--muted); font-size:14px; cursor:pointer; }
    .stores-pop-x:hover { background:var(--bg); color:var(--text); }
    .stores-pop-note { margin:0 0 10px; color:var(--muted); font-size:11.5px; line-height:1.45; }
    .stores-pop-list { list-style:none; margin:0 0 10px; padding:0; display:flex; flex-direction:column; gap:4px; }
    .stores-pop-row { display:flex; align-items:center; gap:8px; padding:5px 8px; border:1px solid var(--border);
      border-radius:8px; background:var(--panel); font-size:12.5px; }
    .stores-pop-row.off { border-style:dashed; background:var(--bg); color:var(--muted); }
    .stores-pop-row[draggable="true"] { cursor:grab; }
    .stores-pop-row.dragging { opacity:.45; }
    .stores-pop-grip { color:var(--muted); font-size:13px; line-height:1; user-select:none; }
    .stores-pop-row.off .stores-pop-grip { visibility:hidden; }
    .stores-pop-row label { display:flex; align-items:center; gap:7px; min-width:0; flex:1 1 auto; cursor:pointer; }
    .stores-pop-name { overflow:hidden; text-overflow:ellipsis; white-space:nowrap; }
    .stores-pop-foot { display:flex; align-items:center; justify-content:space-between; gap:10px; font-size:11.5px; }
    .delivery-error { display:flex; align-items:center; gap:12px; justify-content:space-between; }

    /* ---------- вкладки правила ---------- */
    .rule-panel { padding:18px; border:1px solid var(--border); border-left:3px solid var(--brand-blue-dark); border-radius:12px; background:var(--bg); }
    .rule-panel h3 { margin:0 0 6px; font-size:16px; }
    .rule-panel > p { max-width:760px; margin:0 0 16px; color:var(--muted); font-size:12px; line-height:1.55; }
    .rule-chips { display:grid; grid-template-columns:repeat(7, minmax(0, 1fr)); gap:8px; max-width:560px; }
    .rule-chips-month { grid-template-columns:repeat(auto-fill, minmax(58px, 1fr)); max-width:none; }
    .rule-chip { min-width:0; min-height:40px; padding:4px; border:1px solid var(--border); border-radius:8px; background:var(--panel); color:var(--text); font:inherit; font-variant-numeric:tabular-nums; cursor:pointer; transition:background .12s ease,border-color .12s ease; }
    .rule-chip.active { background:var(--brand-blue-dark); border-color:var(--brand-blue-dark); color:#fff; font-weight:600; }
    .rule-chip:hover:not(:disabled) { border-color:var(--brand-blue-dark); }
    .rule-chip:disabled { opacity:.6; cursor:wait; }
    /* цвет чипов повторяет цвет этих дат в календаре: неделя — зелёный, месяц — янтарный */
    .rule-week-mode .rule-chip.active { background:var(--green); border-color:var(--green); }
    .rule-month-mode .rule-chip.active { background:var(--amber); border-color:var(--amber); }
    .rule-chip-head { display:flex; align-items:baseline; justify-content:space-between; gap:12px; margin-bottom:10px; font-size:12px; color:var(--muted); }
    .rule-note { margin-top:12px; color:var(--muted); font-size:12px; line-height:1.5; }
    .rule-upcoming { margin-top:18px; padding-top:14px; border-top:1px dashed var(--border); }
    .rule-upcoming b { display:block; margin-bottom:8px; font-size:11px; font-weight:700; letter-spacing:.05em; text-transform:uppercase; color:var(--muted); }
    .rule-dates { display:flex; flex-wrap:wrap; gap:6px; margin:0; padding:0; list-style:none; }
    .rule-dates li { padding:5px 10px; border:1px solid var(--border); border-radius:999px; background:var(--panel); font-size:12px; font-variant-numeric:tabular-nums; text-transform:capitalize; }
    .rule-dates li.rule-week { border-color:var(--green); background:var(--green-soft); color:var(--green); }
    .rule-dates li.rule-month { border-color:var(--amber); background:var(--amber-soft); color:var(--amber); }
    .rule-dates li.rule-both { border-color:var(--green); color:var(--text); background:linear-gradient(135deg, var(--green-soft) 0 50%, var(--amber-soft) 50% 100%); box-shadow:inset 0 0 0 1px var(--amber); }
    .rule-status { margin-top:14px; min-height:18px; font-size:12px; color:var(--muted); }
    .rule-actions { display:flex; align-items:center; flex-wrap:wrap; gap:10px; margin-top:16px; }
    @media (max-width:640px) {
      .rule-panel { padding:14px 10px; }
      .rule-chips { gap:6px; }
      .rule-chip { min-height:44px; }
      .delivery-months { grid-template-columns:1fr; }
    }
    @media (max-width:1150px) and (min-width:901px) {
      .delivery-months { gap:10px; }
      .delivery-month { padding:12px 6px; }
      .delivery-grid { gap:2px; }
      .delivery-day { height:36px; }
      .delivery-month-head { flex-direction:column; align-items:flex-start; }
    }
    @media (max-width:900px) {
      .delivery-months { grid-template-columns:1fr; gap:14px; }
      .delivery-day { height:44px; }
    }

    /* Settings page visual system */
    :host { display:block; color:var(--text); }
    .settings-topbar { align-items:center; gap:16px; margin-bottom:18px; }
    .settings-heading { min-width:0; }
    .settings-heading .page-title { display:flex; align-items:center; gap:10px; font-size:26px; font-weight:750; letter-spacing:-.035em; }
    .settings-heading p { margin:6px 0 0; color:var(--muted); font-size:13px; line-height:1.5; }
    .settings-top-actions { display:flex; align-items:center; gap:8px; margin-left:auto; }
    /* ---------- реквизиты производства ---------- */
    .prod-grid { display:grid; grid-template-columns:repeat(auto-fit, minmax(230px, 1fr)); gap:14px; max-width:900px; margin-bottom:14px; }
    .prod-grid label.wide { grid-column:1 / -1; }
    .prod-grid label span, .prod-note span { display:block; color:var(--muted); font-size:11px; font-weight:400; line-height:1.45; margin-top:4px; }
    .prod-accounts { max-width:420px; }
    .prod-accounts textarea, .prod-note textarea { width:100%; font:inherit; font-size:13px; resize:vertical; }

    /* ---------- верхнее меню: пилюли по группам, у каждой свой контент ---------- */
    .settings-tabs { margin:0 0 16px; }
    .settings-tabbody .settings-section { margin:0; }
    .settings-section { margin:0 0 18px; padding:22px; border:1px solid var(--border); border-radius:14px; background:var(--panel); box-shadow:0 5px 18px rgba(15,23,42,.035); }
    .settings-section > h3 { display:flex; align-items:center; gap:9px; margin:0 0 7px; font-size:17px; font-weight:700; letter-spacing:-.015em; }
    .settings-section > .muted { max-width:850px; margin-bottom:16px !important; line-height:1.55; }
    .settings-section .hr { border:0; border-top:1px solid var(--border); margin:20px 0; }
    .settings-section .btn { transition:background .15s ease,border-color .15s ease,transform .15s ease; }
    .settings-section .btn:not(:disabled):active { transform:translateY(1px); }
    .settings-section input:not([type="checkbox"]):not([type="color"]), .settings-section select { min-height:38px; border-radius:8px; }
    .settings-section input:focus-visible, .settings-section select:focus-visible, .settings-section button:focus-visible { outline:3px solid color-mix(in srgb,var(--brand-blue-dark) 30%,transparent); outline-offset:2px; }
    .settings-section .tbl { width:100%; border-collapse:separate; border-spacing:0; overflow:hidden; border:1px solid var(--border); border-radius:10px; }
    .settings-section .tbl th { padding:11px 13px; background:var(--bg); color:var(--muted); font-size:11px; font-weight:700; letter-spacing:.055em; text-transform:uppercase; }
    .settings-section .tbl td { padding:11px 13px; border-top:1px solid var(--border); vertical-align:middle; }
    .settings-section .tbl tr:hover td { background:color-mix(in srgb,var(--bg) 55%,transparent); }
    .settings-section .tbl .btn { min-width:34px; min-height:32px; }
    .settings-section .row.mt { display:flex; align-items:center; flex-wrap:wrap; gap:9px; padding:14px; margin-top:12px; border:1px dashed var(--border); border-radius:10px; background:var(--bg); }
    .settings-section .row.mt input:first-child { flex:1 1 200px; max-width:320px !important; }
    .cat-badge { flex:0 0 28px; width:28px; height:28px; border:1px solid rgba(15,23,42,.06); }
    .pc-icon { min-width:145px; }
    .pc-color { cursor:pointer; border:1px solid var(--border); border-radius:7px; background:var(--panel); }
    .settings-section .badge { vertical-align:middle; }
    .settings-section .ok-msg, .settings-section .err { border-radius:9px; padding:10px 12px; }
    .excel-sync { display:flex; align-items:center; gap:16px; margin-top:16px; padding:18px; border:1px dashed var(--border); border-radius:12px; background:var(--bg); }
    .excel-sync-info { display:flex; flex-direction:column; gap:4px; min-width:0; }
    .excel-sync-info b { font-size:14px; }
    .excel-sync-info span { max-width:640px; color:var(--muted); font-size:12px; line-height:1.5; }
    .excel-sync .btn { flex:0 0 auto; margin-left:auto; }
    /* глобальный --accent сейчас почти белый — для главного действия берём фирменный тёмно-синий */
    .excel-sync .btn.primary { background:var(--brand-blue-dark); border-color:var(--brand-blue-dark); color:#fff; }
    .excel-sync .btn.primary:hover:not(:disabled) { background:var(--brand-blue); border-color:var(--brand-blue); }
    .excel-sync .btn:disabled { cursor:progress; opacity:.75; }
    .excel-history { margin-top:12px; }
    /* ---------- документ копии: сетка и листы как в Excel ---------- */
    .excel-doc { margin-top:16px; border:1px solid var(--border); border-radius:10px; overflow:hidden; background:#fff; }
    .excel-doc-bar { display:flex; flex-wrap:wrap; align-items:baseline; gap:4px 14px; padding:9px 12px; border-bottom:1px solid var(--border); background:var(--bg); font-size:12px; }
    .excel-doc-name { font-size:13px; font-weight:700; }
    .excel-doc-bar a { color:var(--brand-blue-dark); font-weight:600; text-decoration:none; }
    .excel-doc-bar a:hover { text-decoration:underline; }
    /* Лист разворачивается на всю высоту: вертикальной прокрутки внутри нет, только окно браузера. */
    .excel-grid-wrap { overflow-x:auto; overflow-y:visible; }
    .excel-grid { width:100%; border-collapse:separate; border-spacing:0; font-size:12px; }
    .excel-grid th, .excel-grid td { padding:5px 9px; border-right:1px solid #e3e8ef; border-bottom:1px solid #e3e8ef; text-align:left; white-space:nowrap; }
    .excel-grid td.num { text-align:right; font-variant-numeric:tabular-nums; }
    .excel-grid thead th { position:sticky; top:0; z-index:1; height:23px; padding:3px 9px; background:#f3f2f1; color:#5f6368; font-weight:600; }
    .excel-grid thead .link-col { background:#dcebf9; color:var(--brand-blue-dark); text-align:center; }
    .excel-grid thead .local-name { background:#eaf5ea; color:#2f6b3a; text-align:center; }
    .excel-grid thead .local-min { background:#eaf5ea; color:#2f6b3a; text-align:center; }
    .excel-grid td.link-id { background:#f4f9ff; color:var(--brand-blue-dark); font-weight:600; text-align:right; font-variant-numeric:tabular-nums; }
    .excel-grid td.link-id.miss { background:#fff; color:#c7cdd5; font-weight:400; }
    .excel-grid td.local-name { background:#f5fbf5; color:#2f6b3a; white-space:nowrap; }
    .excel-grid td.local-name.miss { background:#fff; }
    .excel-grid td.local-min { background:#f5fbf5; color:#2f6b3a; text-align:right; font-variant-numeric:tabular-nums; }
    .excel-grid td.local-min.miss { background:#fff; color:#c7cdd5; }
    .excel-grid .store-id { display:inline-block; margin-left:5px; padding:0 5px; border-radius:8px; background:#dcebf9; color:var(--brand-blue-dark); font-size:10px; font-weight:700; line-height:16px; vertical-align:middle; }
    .excel-grid td.link-pick { background:#fffdf3; padding:2px 4px; }
    .excel-grid td.link-pick button { width:100%; border:1px dashed #c9a227; border-radius:6px; background:#fff; color:#7a5b00; font:inherit; font-size:11px; padding:3px 6px; cursor:pointer; white-space:nowrap; }
    .excel-grid td.link-pick button:hover { background:#fff7dd; }
    .excel-grid .link-edit { border:0; background:transparent; color:var(--brand-blue-dark); font-size:11px; padding:0 2px; cursor:pointer; }
    .excel-grid .link-price { display:inline-block; margin-left:5px; padding:0 5px; border-radius:8px; background:var(--green-soft); color:var(--green); font-size:10px; font-weight:700; line-height:16px; vertical-align:middle; }
    .excel-grid .link-off { display:inline-block; margin-left:5px; padding:0 5px; border-radius:8px; background:var(--amber-soft); color:var(--amber); font-size:10px; font-weight:700; line-height:16px; vertical-align:middle; }
    .link-scrim { position:fixed; inset:0; z-index:80; }
    .link-pop { position:fixed; z-index:81; width:min(430px, calc(100vw - 16px)); max-height:min(72vh, 560px); display:flex; flex-direction:column;
                padding:12px; background:var(--panel); border:1px solid var(--border); border-radius:14px; box-shadow:0 18px 50px rgba(10,18,32,.28); }
    .link-pop-head { display:flex; align-items:flex-start; justify-content:space-between; gap:10px; margin-bottom:10px; }
    .link-pop-head b { display:block; font-size:14px; letter-spacing:-.01em; }
    .link-pop-head span { display:block; margin-top:3px; font-size:11.5px; color:var(--muted); overflow:hidden; text-overflow:ellipsis; white-space:nowrap; }
    .link-pop-x { border:0; background:transparent; color:var(--muted); cursor:pointer; font-size:14px; line-height:1; padding:2px 4px; border-radius:6px; }
    .link-pop-x:hover { background:#eef3f8; color:var(--ink); }
    .link-search { margin-bottom:8px; }
    .link-search input { width:100%; padding:8px 10px; font-size:13px; border:1px solid var(--border); border-radius:9px; background:#fbfcfd; }
    .link-search input:focus { outline:none; border-color:var(--brand-blue); background:#fff; box-shadow:0 0 0 3px var(--accent-soft); }
    .link-list { flex:1; min-height:0; overflow:auto; display:flex; flex-direction:column; gap:4px; margin:0 -4px; padding:0 4px; }
    .link-opt { display:flex; flex-direction:column; gap:3px; width:100%; text-align:left; padding:8px 10px; border:1px solid transparent;
                border-radius:9px; background:#fff; font:inherit; color:var(--text); cursor:pointer; }
    .link-opt:hover { background:#f6fafe; border-color:#cfe0ef; }
    .link-opt.on { border-color:var(--brand-blue); background:#f2f8fc; }
    .link-opt:disabled { opacity:.6; cursor:progress; }
    .lo-main { display:flex; align-items:baseline; justify-content:space-between; gap:8px; }
    .lo-name { font-size:13.5px; font-weight:600; line-height:1.25; }
    .lo-price { flex:none; font-size:11px; font-weight:700; color:var(--green); background:var(--green-soft); border-radius:999px; padding:1px 7px; }
    .lo-sub { display:flex; align-items:center; gap:6px; flex-wrap:wrap; font-size:11px; color:var(--muted); }
    .lo-unit { color:var(--accent); background:var(--accent-soft); border-radius:999px; padding:0 6px; font-weight:600; }
    .lo-note { color:var(--amber); background:var(--amber-soft); border-radius:999px; padding:0 6px; font-weight:600; }
    .link-empty { margin:0; padding:18px 8px; text-align:center; font-size:12.5px; color:var(--muted); }
    .link-foot { margin-top:8px; font-size:11px; color:var(--muted); }
    .link-unset { width:100%; margin-top:8px; padding:7px; border:1px solid #e5b4b4; border-radius:9px; background:#fff; color:#b03a2e; font:inherit; font-size:12.5px; cursor:pointer; }
    .link-unset:hover { background:#fdf4f4; }
    .link-unset:disabled { opacity:.6; cursor:progress; }
    .sheet-unmatched { padding:8px 12px; border-bottom:1px solid var(--border); background:var(--amber-soft); color:#7a5b00; font-size:12px; line-height:1.5; }
    /* Наклейки */
    .labels-head { display: flex; align-items: flex-start; justify-content: space-between; gap: 12px; margin-bottom: 8px; }
    .labels-head h2 { margin: 0; }
    .labels-head p { margin: 4px 0 0; color: var(--muted); font-size: 13px; }
    .labels-group { margin-top: 16px; }
    .labels-group h3 { margin: 0 0 8px; font-size: 12px; font-weight: 800; letter-spacing: .06em; text-transform: uppercase; color: var(--muted); }
    .labels-grid { display: grid; grid-template-columns: repeat(auto-fill, minmax(220px, 1fr)); gap: 10px; }
    .label-card { display: flex; flex-direction: column; border: 1px solid var(--border); border-radius: 12px; background: #fff; overflow: hidden; }
    .label-cover {
      display: flex; flex-direction: column; align-items: center; gap: 6px;
      padding: 18px 12px 16px; border: 0; cursor: pointer; text-align: center;
      background: linear-gradient(180deg, #fbfaf6 0%, #f3f0e8 100%); color: var(--text);
    }
    .label-cover:hover { background: linear-gradient(180deg, #f6f3ea 0%, #ebe6da 100%); }
    .label-glyph { font-size: 30px; line-height: 1; }
    .label-name { font-size: 13px; font-weight: 700; line-height: 1.3; }
    .label-dim { font-size: 11px; color: var(--muted); font-variant-numeric: tabular-nums; }
    .label-foot { display: flex; align-items: center; justify-content: space-between; gap: 8px; padding: 8px 10px; border-top: 1px solid var(--border); }
    .label-size { font-size: 11px; color: var(--muted); font-variant-numeric: tabular-nums; }
    .label-actions { display: flex; gap: 6px; }
    .label-actions .btn, .label-modal-actions .btn { text-decoration: none; }
    .label-backdrop { position: fixed; inset: 0; z-index: 120; background: rgba(10, 18, 32, .5); }
    .label-modal {
      position: fixed; z-index: 121; inset: 24px; display: flex; flex-direction: column;
      background: var(--panel); border: 1px solid var(--border); border-radius: 14px;
      overflow: hidden; box-shadow: 0 16px 48px rgba(10, 18, 32, .3);
    }
    .label-modal-head { display: flex; align-items: center; justify-content: space-between; gap: 12px; padding: 10px 14px; border-bottom: 1px solid var(--border); }
    .label-modal-head b { display: block; font-size: 14px; }
    .label-modal-head span { font-size: 12px; color: var(--muted); }
    .label-modal-actions { display: flex; align-items: center; gap: 8px; }
    .label-modal-x { border: 0; background: transparent; color: var(--muted); font-size: 18px; line-height: 1; cursor: pointer; padding: 4px 8px; border-radius: 6px; }
    .label-modal-x:hover { background: color-mix(in srgb, var(--panel) 70%, transparent); color: var(--text); }
    .label-frame { flex: 1; width: 100%; border: 0; background: #fff; }
    @media (max-width: 640px) {
      .label-modal { inset: 8px; }
      .label-modal-head { align-items: flex-start; flex-direction: column; }
    }
    .excel-grid .corner { position:sticky; left:0; z-index:2; min-width:38px; width:38px; background:#f3f2f1; color:#9aa0a6; text-align:center; font-weight:400; }
    .excel-grid thead .corner { z-index:3; }
    .excel-grid .row-num { position:sticky; left:0; z-index:1; min-width:38px; width:38px; background:#f8f9fa; color:#9aa0a6; text-align:center; font-weight:400; }
    .excel-grid tbody tr:hover td { background:#f6faff; }
    .excel-grid .no-rows { padding:18px; color:var(--muted); text-align:center; }
    .excel-tabs-bar { display:flex; align-items:stretch; border-top:1px solid var(--border); background:#f3f2f1; }
    .excel-tabs-bar .tabs-arrow { flex:none; width:30px; border:0; background:#f3f2f1; color:#5f6368; font:inherit; font-size:16px; line-height:1;
                                     cursor:pointer; }
    .excel-tabs-bar .tabs-arrow:hover { background:#e4e4e4; color:#217346; }
    .excel-tabs-bar .tabs-arrow:first-child { border-right:1px solid #dcdcdc; }
    .excel-tabs-bar .tabs-arrow:last-child { border-left:1px solid #dcdcdc; }
    .excel-tabs { display:flex; flex:1; min-width:0; overflow-x:auto; background:#f3f2f1; scrollbar-width:thin; scroll-behavior:smooth; }
    .excel-tabs button { flex:0 0 auto; padding:7px 14px; border:0; border-right:1px solid #dcdcdc; background:transparent; color:#4a4a4a; font:inherit; font-size:12px; cursor:pointer; }
    .excel-tabs button:hover { background:#e8e8e8; }
    .excel-tabs button.on { background:#fff; color:#217346; font-weight:700; box-shadow:inset 0 -2px 0 #217346; }
    .excel-tabs .tab-badge { display:inline-flex; align-items:center; justify-content:center; min-width:18px; height:18px; margin-left:6px; padding:0 5px; border-radius:9px; background:#d93025; color:#fff; font-size:11px; font-weight:700; line-height:1; vertical-align:middle; }
    @media (max-width:640px) {
      .excel-sync { align-items:stretch; flex-direction:column; }
      .excel-sync .btn { margin-left:0; min-height:44px; }
    }
    @media (max-width:700px) {
      .settings-heading .page-title { font-size:22px; }
      .settings-topbar { align-items:flex-start; }
      .settings-top-actions { gap:6px; }
      .settings-section, .delivery-block { padding:16px 12px; border-radius:11px; }
      .settings-tabs { margin-bottom:12px; }
      .settings-section .tbl { display:block; overflow-x:auto; white-space:nowrap; }
      .delivery-head { gap:14px; }
      .delivery-tabs { flex-wrap:wrap; }
      .delivery-tabs button { flex:1 1 40%; }
      .delivery-nav { width:100%; }
      .delivery-nav .btn:not(.delivery-arrow) { flex:1; }
      .delivery-footer { align-items:flex-start; flex-direction:column; }
      .delivery-status { text-align:left; }
      .settings-section .row.mt input:first-child { flex-basis:100%; max-width:none !important; }
    }
    @media (prefers-reduced-motion:reduce) {
      .settings-section .btn, .delivery-day, .rule-chip { transition:none; }
    }
  `],
  template: `
    <div class="bar settings-topbar">
      <div class="settings-heading">
        <h1 class="page-title" style="margin:0">⚙️ Настройки</h1>
        <p>Управление доставками, интеграциями и справочниками производства</p>
      </div>
      <div class="settings-top-actions">
        <button class="btn sm" (click)="pwdOpen.set(true)">🔒 {{ 'common.password' | translate }}</button>
        <button class="btn sm" (click)="load()" [disabled]="busy()" aria-label="Обновить настройки" title="Обновить">⟳</button>
      </div>
    </div>
    @if (pwdOpen()) {
      <app-password-form (closed)="pwdOpen.set(false)" />
    }
    @if (err()) { <div class="err">{{ err() }}</div> }
    @if (msg()) { <div class="ok-msg">{{ msg() }}</div> }

    <div class="settings-tabs">
      <app-tab-strip [tabs]="settingsTabs" [active]="settingsTab()" [wrap]="true" ariaLabel="Разделы настроек"
                     (pick)="openSettingsTab($event)" />
      <div class="settings-tabbody">

    <section id="settings-panel-delivery" class="panel settings-section delivery-block" role="tabpanel"
             aria-labelledby="settings-tab-delivery" [hidden]="settingsTab() !== 'delivery'"
             [attr.aria-busy]="calendarLoading()">
      <div class="delivery-head">
        <div>
          <h2 id="delivery-title">📅 Доставки</h2>
          <p>Календарь производственных доставок и правила, которые заполняют его сами.</p>
        </div>
        <div class="delivery-summary" aria-label="Сводка по доставкам">
          <span class="pill blue">Ближайшая: {{ nextDeliveryLabel() }}</span>
          <span class="pill gray">В периоде: {{ deliveriesInWindow() }}</span>
          <span class="pill" [class.green]="ruleActive()" [class.gray]="!ruleActive()">Авто: {{ ruleSummaryLabel() }}</span>
        </div>
      </div>

      <div class="delivery-cutoff">
        <div class="delivery-cutoff-text">
          <b>Приём заказа магазина</b>
          <span>
            За сколько часов до конца дня доставки заказ перестаёт приниматься. При 36 ч заказ
            на вторник закрывается в понедельник в 12:00.
          </span>
        </div>
        <label class="delivery-cutoff-field">
          <input type="number" min="0" max="240" step="1" inputmode="numeric"
                 aria-label="Срок приёма заказа, часов"
                 [ngModel]="cutoffHours()" (ngModelChange)="cutoffHours.set($event)"
                 [disabled]="cutoffSaving()" />
          <span>ч</span>
        </label>
        <button type="button" class="btn sm primary" (click)="saveCutoff()"
                [disabled]="cutoffSaving() || cutoffHours() === null">Сохранить</button>
        @if (cutoffErr()) { <span class="delivery-cutoff-err" role="alert">{{ cutoffErr() }}</span> }
        @else if (cutoffMsg()) { <span class="delivery-cutoff-ok" role="status">{{ cutoffMsg() }}</span> }
      </div>

      <div class="delivery-cutoff">
        <div class="delivery-cutoff-text">
          <b>Фиксация документов</b>
          <span>
            В это время дня доставки Otpremnica выписывается: цены и состав замораживаются.
            После этого документ можно изменить только особым действием с записью в журнал.
          </span>
        </div>
        <label class="delivery-cutoff-field">
          <input type="time" style="width:104px" aria-label="Время фиксации документов"
                 [ngModel]="docIssueTime()" (ngModelChange)="docIssueTime.set($event)"
                 [disabled]="docIssueSaving()" />
        </label>
        <button type="button" class="btn sm primary" (click)="saveDocIssue()"
                [disabled]="docIssueSaving() || !docIssueTime()">Сохранить</button>
        @if (docIssueErr()) { <span class="delivery-cutoff-err" role="alert">{{ docIssueErr() }}</span> }
        @else if (docIssueMsg()) { <span class="delivery-cutoff-ok" role="status">{{ docIssueMsg() }}</span> }
      </div>

      <div class="tabs delivery-tabs" role="tablist" aria-label="Разделы доставок">
        <button type="button" role="tab" [class.on]="deliveryTab() === 'calendar'"
                [attr.aria-selected]="deliveryTab() === 'calendar'" (click)="goDeliveryTab('calendar')">🗓 Календарь</button>
        <button type="button" role="tab" [class.on]="deliveryTab() === 'week'"
                [attr.aria-selected]="deliveryTab() === 'week'" (click)="goDeliveryTab('week')">🔁 Каждую неделю</button>
        <button type="button" role="tab" [class.on]="deliveryTab() === 'month'"
                [attr.aria-selected]="deliveryTab() === 'month'" (click)="goDeliveryTab('month')">📆 Каждый месяц</button>
      </div>

      @if (ruleErr()) { <div class="err" role="alert">{{ ruleErr() }}</div> }
      @if (calendarErr()) {
        <div class="err delivery-error" role="alert">
          <span>{{ calendarErr() }}</span>
          <button type="button" class="btn sm" [disabled]="calendarLoading() || calendarSaving().size > 0 || ruleSaving()" (click)="loadCalendar()">Обновить</button>
        </div>
      }

      @if (deliveryTab() === 'calendar') {
        <div class="delivery-nav" aria-label="Период календаря">
          <span class="delivery-range">{{ calendarMonths()[0].label }} — {{ calendarMonths()[2].label }}</span>
          <button type="button" class="btn delivery-arrow" aria-label="Предыдущие три месяца"
                  [disabled]="calendarLoading() || calendarSaving().size > 0 || ruleSaving()" (click)="moveCalendar(-3)">←</button>
          <button type="button" class="btn" [disabled]="calendarLoading() || calendarSaving().size > 0 || ruleSaving() || calendarOffset() === 0"
                  (click)="moveCalendar(-calendarOffset())">Текущий месяц</button>
          <button type="button" class="btn delivery-arrow" aria-label="Следующие три месяца"
                  [disabled]="calendarLoading() || calendarSaving().size > 0 || ruleSaving()" (click)="moveCalendar(3)">→</button>
        </div>
        <div class="delivery-months">
          @for (month of calendarMonths(); track month.key) {
            <section class="delivery-month" [attr.aria-labelledby]="'delivery-month-' + month.key">
              <div class="delivery-month-head">
                <h3 [id]="'delivery-month-' + month.key">{{ month.label }}</h3>
                <span>Доставок: {{ deliveriesInMonth(month.key) }}</span>
              </div>
              <div class="delivery-grid">
                @for (weekday of calendarWeekdays; track weekday) {
                  <span class="delivery-weekday" aria-hidden="true">{{ weekday }}</span>
                }
                @for (day of month.days; track $index) {
                  @if (day) {
                    <div class="delivery-cell">
                      <button type="button" class="delivery-day" [class.weekend]="day.weekend"
                              [class.today]="day.date === calendarToday()" [class.selected]="deliveryDates().has(day.date)"
                              [class.rule]="ruleKind(day.date)" [class.rule-week]="ruleKind(day.date) === 'week'"
                              [class.rule-month]="ruleKind(day.date) === 'month'" [class.rule-both]="ruleKind(day.date) === 'both'"
                              [class.locked]="day.date <= calendarToday()"
                              [class.pending]="calendarSaving().has(day.date)" [attr.data-date]="day.date"
                              [attr.aria-label]="day.label" [attr.aria-pressed]="deliveryDates().has(day.date)"
                              [attr.aria-current]="day.date === calendarToday() ? 'date' : null"
                              [attr.title]="ruleHint(day.date)"
                              [disabled]="!calendarReady() || ruleSaving() || day.date <= calendarToday() || calendarSaving().has(day.date)" (click)="toggleDelivery(day)">
                        {{ day.number }}
                        @if (deliveryDays().has(day.date)) {
                          <svg viewBox="0 0 12 12" aria-hidden="true"><path d="M2 6l2.5 2.5L10 3" fill="none" stroke="currentColor" stroke-width="1.7" /></svg>
                        }
                      </button>
                      @if (deliveryDays().has(day.date) && day.date > calendarToday()) {
                        <button type="button" class="day-stores-btn" [class.limited]="!!calendarStores()[day.date]"
                                [attr.aria-label]="'Магазины доставки ' + day.label" [title]="dayStoresTitle(day.date)"
                                aria-haspopup="dialog" (click)="openStoresPopover(day, $event)">
                          🏪@if (calendarStores()[day.date]) {<span>{{ dayStoresLabel(day.date) }}</span>}
                        </button>
                      }
                    </div>
                  } @else { <span aria-hidden="true"></span> }
                }
              </div>
            </section>
          }
        </div>
        <div class="delivery-footer">
          <div class="delivery-legend">
            <span><i class="delivery-swatch selected" aria-hidden="true"></i>Вручную</span>
            <span><i class="delivery-swatch rule-week" aria-hidden="true"></i>По правилу недели</span>
            <span><i class="delivery-swatch rule-month" aria-hidden="true"></i>По правилу месяца</span>
            <span><i class="delivery-swatch rule-both" aria-hidden="true"></i>Оба правила</span>
            <span><i class="delivery-swatch selected rule-week" aria-hidden="true"></i>Вручную + правило</span>
            <span><i class="delivery-swatch today" aria-hidden="true"></i>Сегодня</span>
          </div>
          <div class="delivery-status" role="status" aria-live="polite">
            @if (calendarLoading()) { Загружаем расписание… }
            @else if (calendarSaving().size) { Сохраняем… }
            @else { {{ calendarMsg() || 'Изменения сохраняются автоматически. Клик ставит или снимает ручную отметку, правило он не выключает.' }} }
          </div>
        </div>
      }

      @if (storePopover(); as pop) {
        <div class="stores-pop-backdrop" (click)="closeStoresPopover()"></div>
        <div class="stores-pop" role="dialog" aria-label="Магазины доставки" [style.left.px]="pop.left" [style.top.px]="pop.top" [style.maxHeight.px]="pop.maxHeight">
          <div class="stores-pop-head">
            <b>Магазины доставки · {{ pop.label }}</b>
            <button type="button" class="stores-pop-x" aria-label="Закрыть" (click)="closeStoresPopover()">✕</button>
          </div>
          <p class="stores-pop-note">
            Заказывать на эту дату смогут только отмеченные магазины.
            Порядок меняется перетаскиванием за ⠿.
          </p>
          @if (storePopoverErr()) { <div class="err" role="alert">{{ storePopoverErr() }}</div> }
          @if (!storePopoverRows().length) {
            <p class="muted">Загрузка…</p>
          } @else {
            <ul class="stores-pop-list" (dragover)="$event.preventDefault()">
              @for (row of storePopoverRows(); track row.id) {
                <li class="stores-pop-row" [class.off]="!row.checked" [class.dragging]="dragStoreId() === row.id"
                    [attr.draggable]="row.checked && !storePopoverSaving() ? 'true' : null"
                    (dragstart)="onStoreDragStart(row, $event)" (dragover)="onStoreDragOver(row, $event)"
                    (drop)="onStoreDrop(row, $event)" (dragend)="onStoreDragEnd()">
                  <span class="stores-pop-grip" aria-hidden="true">⠿</span>
                  <label>
                    <input type="checkbox" [checked]="row.checked" [disabled]="storePopoverSaving()"
                           (change)="toggleStoreInPopover(row)" />
                    <b>{{ row.code }}</b>
                    <span class="stores-pop-name">{{ row.name }}</span>
                  </label>
                </li>
              }
            </ul>
          }
          <div class="stores-pop-foot">
            <button type="button" class="btn sm" [disabled]="storePopoverSaving() || !calendarStores()[pop.date]"
                    (click)="resetStoresPopover()">Все магазины</button>
            <span class="muted" role="status">
              @if (storePopoverSaving()) { Сохраняем… } @else { {{ popoverSummary(pop.date) }} }
            </span>
          </div>
        </div>
      }

      @if (deliveryTab() === 'week' || deliveryTab() === 'month') {
        <div class="rule-panel" [class.rule-week-mode]="deliveryTab() === 'week'" [class.rule-month-mode]="deliveryTab() === 'month'">
          <h3>{{ deliveryTab() === 'week' ? 'Доставки каждую неделю' : 'Доставки каждый месяц' }}</h3>
          <p>
            @if (deliveryTab() === 'week') {
              Выберите дни недели — сервер сам добавит доставки во все будущие недели, пока правило включено.
              Никакого периода указывать не нужно.
            } @else {
              Выберите числа месяца — сервер сам добавит доставки в каждый будущий месяц.
              Если числа в месяце нет (например 31 февраля), оно просто пропускается.
            }
          </p>

          <div class="rule-chip-head">
            <span>{{ deliveryTab() === 'week' ? 'Дни недели' : 'Числа месяца' }}</span>
            @if (deliveryTab() === 'week' ? !!ruleWeekdays().length : !!ruleMonthDays().length) {
              <button type="button" class="btn sm" [disabled]="ruleSaving()" (click)="clearCurrentRule()">Сбросить выбор</button>
            }
          </div>
          <div class="rule-chips" [class.rule-chips-month]="deliveryTab() === 'month'">
            @if (deliveryTab() === 'week') {
              @for (weekday of calendarWeekdays; track weekday; let i = $index) {
                <button type="button" class="rule-chip" [class.active]="ruleWeekdays().includes(i + 1)"
                        [attr.aria-label]="ruleWeekdayNames[i]" [attr.aria-pressed]="ruleWeekdays().includes(i + 1)"
                        [disabled]="ruleSaving()" (click)="toggleRuleDay('week', i + 1)">{{ weekday }}</button>
              }
            } @else {
              @for (day of ruleMonthDayOptions; track day) {
                <button type="button" class="rule-chip" [class.active]="ruleMonthDays().includes(day)"
                        [attr.aria-label]="day + '-е число каждого месяца'" [attr.aria-pressed]="ruleMonthDays().includes(day)"
                        [disabled]="ruleSaving()" (click)="toggleRuleDay('month', day)">{{ day }}</button>
              }
            }
          </div>

          <div class="rule-note">
            Дни недели и числа месяца складываются: дате достаточно совпасть с одним из списков.
            В календаре дни недели окрашены зелёным, числа месяца — янтарным, совпадение обоих списков
            делит клетку пополам, а ручная отметка на дне правила добавляет синюю полосу. Клик правило
            не выключает: он ставит или снимает только ручную отметку.
          </div>

          <div class="rule-upcoming">
            <b>Ближайшие даты по правилу</b>
            @if (ruleUpcoming().length) {
              <ul class="rule-dates">
                @for (entry of ruleUpcoming(); track entry.date) {
                  <li [class.rule-week]="entry.kind === 'week'" [class.rule-month]="entry.kind === 'month'"
                      [class.rule-both]="entry.kind === 'both'">{{ entry.label }}</li>
                }
              </ul>
            } @else {
              <span class="muted">
                {{ deliveryTab() === 'week' ? 'Ни один день недели не выбран — недели доставки не добавляют.' : 'Ни одно число месяца не выбрано — месяца доставку не добавляют.' }}
              </span>
            }
          </div>

          <div class="rule-actions">
            <button type="button" class="btn" (click)="goDeliveryTab('calendar')">🗓 Открыть календарь</button>
            <span class="rule-status" role="status" aria-live="polite">
              @if (ruleSaving()) { Сохраняем правило… }
              @else { {{ ruleMsg() || 'Выбор сохраняется сразу и действует, пока его не снять.' }} }
            </span>
          </div>
        </div>
      }
    </section>

    <!-- ВАЛЮТА -->
    <div id="settings-panel-currency" class="panel settings-section" role="tabpanel"
         aria-labelledby="settings-tab-currency" [hidden]="settingsTab() !== 'currency'">
      <h3>💱 Валюта</h3>
      <p class="muted" style="font-size:12px; margin:0 0 14px; max-width:720px; line-height:1.55">
        Значок после сумм во всей CRM: склад, накладные, «Умный приход», заказы и отчёты.
        Документы бизнеса — в сербских динарах, поэтому по умолчанию «дин.».
      </p>
      <div class="row" style="align-items:flex-end; gap:12px; flex-wrap:wrap">
        <label class="f" style="max-width:220px">
          Значок валюты
          <input [ngModel]="currencyDraft()" (ngModelChange)="currencyDraft.set($event)"
                 maxlength="6" [disabled]="currencySaving()" placeholder="дин." aria-label="Значок валюты" />
        </label>
        <div class="row" style="gap:6px">
          @for (p of currencyPresets; track p) {
            <button type="button" class="btn sm" [class.primary]="currencyDraft().trim() === p"
                    (click)="currencyDraft.set(p)" [disabled]="currencySaving()">{{ p }}</button>
          }
        </div>
        <button class="btn primary" (click)="saveCurrency()"
                [disabled]="currencySaving() || !currencyDraft().trim()">
          {{ currencySaving() ? 'Сохраняем…' : 'Сохранить' }}
        </button>
      </div>
      <div class="muted" style="font-size:12px; margin-top:10px">
        Пример: <b>{{ trim(12879.55) }} {{ currencyDraft().trim() || 'дин.' }}</b> — так сумма
        появится в таблицах и карточках.
      </div>
      @if (currencyErr()) { <div class="err" style="margin-top:10px" role="alert">{{ currencyErr() }}</div> }
      @else if (currencyMsg()) { <div class="ok-msg" style="margin-top:10px" role="status">{{ currencyMsg() }}</div> }
    </div>

    <!-- Реквизиты производства -->
    <div id="settings-panel-production" class="panel settings-section" role="tabpanel"
         aria-labelledby="settings-tab-production" [hidden]="settingsTab() !== 'production'"
         [attr.aria-busy]="prodLoading()">
      <h3>🏭 Реквизиты производства</h3>
      <p class="muted" style="font-size:12px; margin:0 0 14px; max-width:760px; line-height:1.55">
        Наши данные: их печатает шапка отгрузки (Otpremnica) и блок «Поставщик» в документах.
        Сохранили — следующие отгрузки выйдут уже с новыми реквизитами; ранее напечатанные
        PDF остаются как есть.
      </p>
      @if (prodLoading()) {
        <div class="muted" style="font-size:13px">Загружаем реквизиты…</div>
      } @else {
        @if (prod()) {
          <div class="prod-grid">
            @for (f of prodFields; track f.key) {
              <label class="f" [class.wide]="f.wide">
                {{ f.label }}
                <input [ngModel]="prodDraft()[f.key]" (ngModelChange)="patchProduction(f.key, $event)"
                       [attr.maxlength]="f.max" [disabled]="prodSaving()" [attr.aria-label]="f.label" />
                @if (f.hint) { <span>{{ f.hint }}</span> }
              </label>
            }
          </div>
          <div class="row" style="gap:20px; align-items:flex-start; flex-wrap:wrap">
            <label class="f prod-accounts">
              Банковские счета
              <textarea rows="3" [ngModel]="prodAccounts()" (ngModelChange)="prodAccounts.set($event)"
                        [disabled]="prodSaving()" aria-label="Банковские счета"
                        placeholder="170-003007091300003"></textarea>
              <span>По одному счёту в строке. Первый печатаем в отгрузке.</span>
            </label>
            <label class="f prod-note" style="flex:1 1 320px">
              Примечание
              <textarea rows="3" [ngModel]="prodDraft().note" (ngModelChange)="patchProduction('note', $event)"
                        [attr.maxlength]="500" [disabled]="prodSaving()" aria-label="Примечание"></textarea>
              <span>Заметка видна только на этой вкладке, в документы не попадает.</span>
            </label>
          </div>
          <div class="row" style="gap:10px; align-items:center; margin-top:16px; flex-wrap:wrap">
            <button class="btn primary" (click)="saveProduction()" [disabled]="prodSaving()">
              {{ prodSaving() ? 'Сохраняем…' : 'Сохранить' }}
            </button>
            <button class="btn" (click)="loadProduction(true)" [disabled]="prodSaving()">Сбросить правки</button>
            <span class="muted" style="font-size:12px">
              В отгрузке: PIB {{ prodDraft().pib }} · MBR {{ prodDraft().mb }}
            </span>
          </div>
          @if (prodMsg()) { <div class="ok-msg" style="margin-top:10px" role="status">{{ prodMsg() }}</div> }
        }
        @if (prodErr()) { <div class="err" style="margin-top:6px" role="alert">{{ prodErr() }}</div> }
      }
    </div>

    <!-- Сроки годности готовой продукции -->
    <div id="settings-panel-expiry" class="panel settings-section" role="tabpanel"
         aria-labelledby="settings-tab-expiry" [hidden]="settingsTab() !== 'expiry'"
         [attr.aria-busy]="expiryLoading()">
      <h3>⏳ Сроки годности готовой продукции</h3>
      <p class="muted" style="font-size:12px; margin:0 0 14px; max-width:760px; line-height:1.55">
        Правила для склада готовой продукции: за сколько дней предупреждать об истечении срока,
        какой остаточный срок нужен партии при отгрузке и считается ли дата «Годен до» ещё годной.
      </p>
      @if (expiryLoading()) {
        <div class="muted" style="font-size:13px" role="status">Загружаем сроки годности…</div>
      } @else {
        <div style="display:grid; grid-template-columns:repeat(auto-fit,minmax(220px,1fr)); gap:14px; align-items:start">
          <label class="f">Окно предупреждения, дней
            <input type="number" min="0" max="30" step="1"
                   [ngModel]="expiryWarningDays() ?? ''" (ngModelChange)="setExpiryDays('warningDays', $event)"
                   [disabled]="expirySaving()" aria-label="Окно предупреждения, дней" />
            <span>Партия попадает в «скоро истекает», если до «Годен до» осталось не больше этого числа дней (0–30).</span>
          </label>
          <label class="f">Минимальный срок при отгрузке, дней
            <input type="number" min="0" max="365" step="1"
                   [ngModel]="expiryMinShelfDaysOnShip() ?? ''" (ngModelChange)="setExpiryDays('minShelfDaysOnShip', $event)"
                   [disabled]="expirySaving()" aria-label="Минимальный срок при отгрузке, дней" />
            <span>0 — прежнее правило (годна на дату доставки), N — партия должна быть годна минимум N дней после даты доставки.</span>
          </label>
        </div>
        <div style="margin-top:14px; display:flex; flex-direction:column; gap:4px">
          <label style="display:flex; gap:10px; align-items:flex-start; cursor:pointer; font-weight:600">
            <input type="checkbox" [ngModel]="expiryInclusive()" (ngModelChange)="expiryInclusive.set($event)"
                   [disabled]="expirySaving()" style="width:18px; height:18px; margin:1px 0 0; flex:none"
                   aria-label="Считать дату «Годен до» включительно" />
            <span>Считать дату «Годен до» включительно</span>
          </label>
          <span class="muted" style="font-size:12px; line-height:1.5">
            Включено — в день истечения партия ещё годна; выключено — в день истечения уже недоступна.
          </span>
        </div>
        <div class="row" style="margin-top:14px; gap:10px; align-items:center">
          <button type="button" class="btn primary" (click)="saveFinishedExpiry()"
                  [disabled]="expirySaving() || expiryLoading() || !expiryValid()">
            {{ expirySaving() ? 'Сохраняем…' : 'Сохранить' }}
          </button>
        </div>
        @if (expiryErr()) { <div class="err" style="margin-top:10px" role="alert">{{ expiryErr() }}</div> }
        @else if (expiryMsg()) { <div class="ok-msg" style="margin-top:10px" role="status">{{ expiryMsg() }}</div> }
      }
    </div>

    <!-- GPT -->
    <!-- Труд и зарплата -->
    <div id="settings-panel-labor" class="panel settings-section" role="tabpanel"
         aria-labelledby="settings-tab-labor" [hidden]="settingsTab() !== 'labor'">
      <h3>Труд и зарплата</h3>
      <p class="muted" style="font-size:12px; margin:0 0 14px; max-width:760px; line-height:1.55">
        Средняя зарплата сотрудника при 40-часовой рабочей неделе. Из неё считается стоимость
        человеко-часа: зарплата ÷ {{ trim(laborMonthlyHours) }} ч. Труд в графиках берётся из поля
        «Чел.-ч / ед.» в рецептурах: если оно не заполнено, позиция в статистику труда не входит.
      </p>
      <div style="display:flex; flex-wrap:wrap; gap:18px; align-items:flex-end">
        <label class="f">Средняя зарплата в месяц, {{ currencyDraft().trim() || 'дин.' }}
          <input type="number" min="0" step="0.01" [ngModel]="laborSalary() ?? ''"
                 (ngModelChange)="setLaborSalary($event)" [disabled]="laborSaving()" />
        </label>
        <div style="display:flex; flex-direction:column; gap:2px; padding:8px 12px; border:1px solid var(--border); border-radius:8px; background:var(--bg)">
          <span style="font-size:10.5px; font-weight:700; letter-spacing:.3px; text-transform:uppercase; color:var(--muted)">Стоимость часа</span>
          <b style="font-size:17px">{{ laborHourly() == null ? '—' : trim(laborHourly()!) + ' ' + (currencyDraft().trim() || 'дин.') }}</b>
          <small style="color:var(--muted); font-size:11px">{{ trim(laborMonthlyHours) }} ч в месяц</small>
        </div>
        <button type="button" class="btn primary" (click)="saveLabor()" [disabled]="laborSaving() || laborSalary() == null">
          {{ laborSaving() ? 'Сохраняю…' : 'Сохранить' }}
        </button>
      </div>
      @if (laborErr()) { <div class="err" style="margin-top:10px" role="alert">{{ laborErr() }}</div> }
      @else if (laborMsg()) { <div class="ok-msg" style="margin-top:10px" role="status">{{ laborMsg() }}</div> }
    </div>

    <!-- Расходы производства -->
    <div id="settings-panel-overheads" class="panel settings-section" role="tabpanel"
         aria-labelledby="settings-tab-overheads" [hidden]="settingsTab() !== 'overheads'">
      <h3>Расходы производства</h3>
      <p class="muted" style="font-size:12px; margin:0 0 14px; max-width:760px; line-height:1.55">
        Постоянные месячные расходы. В «Отчёты → Экономика» они разносятся на выбранный период
        пропорционально дням и добавляются к сырью и труду; «в распоряжении» — выручка минус все расходы.
      </p>
      <div style="display:grid; grid-template-columns:repeat(auto-fit,minmax(180px,1fr)); gap:14px; align-items:end">
        <label class="f">Аренда, {{ currencyDraft().trim() || 'дин.' }} / мес
          <input type="number" min="0" step="0.01" [ngModel]="overheads().rentMonthly"
                 (ngModelChange)="setOverhead('rentMonthly', $event)" [disabled]="overheadsSaving()" />
        </label>
        <label class="f">Электричество, {{ currencyDraft().trim() || 'дин.' }} / мес
          <input type="number" min="0" step="0.01" [ngModel]="overheads().electricityMonthly"
                 (ngModelChange)="setOverhead('electricityMonthly', $event)" [disabled]="overheadsSaving()" />
        </label>
        <label class="f">Налоги, {{ currencyDraft().trim() || 'дин.' }} / мес
          <input type="number" min="0" step="0.01" [ngModel]="overheads().taxesMonthly"
                 (ngModelChange)="setOverhead('taxesMonthly', $event)" [disabled]="overheadsSaving()" />
        </label>
        <label class="f">Зарплата (прочие), {{ currencyDraft().trim() || 'дин.' }} / мес
          <input type="number" min="0" step="0.01" [ngModel]="overheads().salaryOtherMonthly"
                 (ngModelChange)="setOverhead('salaryOtherMonthly', $event)" [disabled]="overheadsSaving()" />
        </label>
        <label class="f">Прочее, {{ currencyDraft().trim() || 'дин.' }} / мес
          <input type="number" min="0" step="0.01" [ngModel]="overheads().otherMonthly"
                 (ngModelChange)="setOverhead('otherMonthly', $event)" [disabled]="overheadsSaving()" />
        </label>
        <div style="display:flex; flex-direction:column; gap:2px; padding:8px 12px; border:1px solid var(--border); border-radius:8px; background:var(--bg)">
          <span style="font-size:10.5px; font-weight:700; letter-spacing:.3px; text-transform:uppercase; color:var(--muted)">Итого в месяц</span>
          <b style="font-size:17px">{{ trim(overheadsMonthlyTotal()) }} {{ currencyDraft().trim() || 'дин.' }}</b>
        </div>
      </div>
      <div class="row" style="margin-top:12px">
        <button type="button" class="btn primary" (click)="saveOverheads()" [disabled]="overheadsSaving()">
          {{ overheadsSaving() ? 'Сохраняю…' : 'Сохранить' }}
        </button>
      </div>
      @if (overheadsErr()) { <div class="err" style="margin-top:10px" role="alert">{{ overheadsErr() }}</div> }
      @else if (overheadsMsg()) { <div class="ok-msg" style="margin-top:10px" role="status">{{ overheadsMsg() }}</div> }
    </div>

    <div id="settings-panel-gpt" class="panel settings-section" role="tabpanel"
         aria-labelledby="settings-tab-gpt" [hidden]="settingsTab() !== 'gpt'">
      <h3>🤖 GPT и подключение к OpenAI</h3>
      @if (st(); as s) {
        <div class="row gpt-settings-grid" style="gap:24px; align-items:flex-start">
          <div style="flex:1 1 380px; min-width:0">
            <label style="display:flex; gap:10px; align-items:flex-start; cursor:pointer; font-weight:600">
              <input type="checkbox" [(ngModel)]="viaProxy" [disabled]="busy()" style="width:18px; height:18px; margin:1px 0 0; flex:none" />
              <span>Работать через Tor (прокси)</span>
            </label>
            <div class="muted" style="font-size:12px; margin-top:6px">
              Включайте, если сервер в стране, где OpenAI недоступен: запросы к GPT идут через SOCKS5-прокси.
            </div>
            <label class="f" style="margin-top:14px; max-width:430px">
              Адрес прокси
              <input [(ngModel)]="proxyUrl" [disabled]="busy() || !viaProxy" placeholder="socks5h://127.0.0.1:9050" />
            </label>
          </div>
          <div style="flex:0 1 260px; min-width:0">
            <div class="muted" style="font-size:12px">Прокси</div>
            <div style="margin:4px 0 12px">
              <span class="mono">{{ s.proxy.scheme }}://{{ s.proxy.host }}:{{ s.proxy.port }}</span>
              <span class="badge" [class.green]="s.proxy.reachable" [class.red]="!s.proxy.reachable">
                {{ s.proxy.reachable ? 'порт доступен' : 'недоступен' }}
              </span>
            </div>
            <div class="muted" style="font-size:12px">Ключ OpenAI</div>
            <div style="margin-top:4px">
              @if (s.openai.keyConfigured) { <span class="badge green">ключ задан</span> }
              @else { <span class="badge red">не задан в .env</span> }
              <span class="mono"> {{ s.openai.model }}</span>
            </div>
          </div>
        </div>
        <hr class="hr" />
        <div class="row">
          <button class="btn primary" (click)="save()" [disabled]="busy()">{{ busy() ? 'Сохраняем…' : 'Сохранить' }}</button>
          <button class="btn" (click)="runTest()" [disabled]="testing() || busy()">{{ testing() ? 'Проверяем…' : 'Проверить связь с GPT' }}</button>
        </div>
        @if (test(); as t) {
          @if (t.ok) { <div class="ok-msg" style="margin:12px 0 0">GPT через {{ t.transport }} за {{ (t.ms / 1000).toFixed(1) }} с: «{{ t.reply }}»</div> }
          @else { <div class="err" style="margin:12px 0 0">{{ t.transport }}: {{ t.error }}</div> }
        }
      } @else { <div class="muted" style="font-size:12px">Загружаем…</div> }
    </div>

    <!-- ЧАТ С QODER -->
    <div id="settings-panel-qoder" class="panel settings-section" role="tabpanel"
         aria-labelledby="settings-tab-qoder" [hidden]="settingsTab() !== 'qoder'">
      <h3>💬 Чат с Qoder</h3>
      <div class="muted" style="font-size:12px; margin-bottom:14px">
        Переписка с ИИ-ассистентом. Диалоги сохраняются у вашей учётной записи и доступны с любого устройства.
      </div>
      @if (settingsTab() === 'qoder') { <app-qoder-chat /> }
    </div>

    <!-- КАТЕГОРИИ НОМЕНКЛАТУРЫ -->
    <div id="settings-panel-categories" class="panel settings-section" role="tabpanel"
         aria-labelledby="settings-tab-categories" [hidden]="settingsTab() !== 'categories'">
      <h3>📦 Категории номенклатуры</h3>
      <div class="muted" style="font-size:12px; margin-bottom:10px">
        Список предлагается при выборе категории у позиции склада. При удалении категории её позиции переходят в «прочее».
        Порядок меняется перетаскиванием строк и общий для всех страниц.
      </div>
      @if (catsErr()) { <div class="err">{{ catsErr() }}</div> }
      @if (catsMsg()) { <div class="ok-msg">{{ catsMsg() }}</div> }
      <table class="tbl" aria-label="Категории номенклатуры">
        <tr><th class="drag-grip" aria-label="Перетаскивание"></th><th>Категория</th><th class="num">Позиций</th><th></th></tr>
        @for (c of cats(); track c.id) {
          <tr class="row-drag"
              [attr.draggable]="editingCat() === c.id ? null : 'true'"
              [class.dragging]="dragCatId() === c.id"
              [class.drop-target]="dragCatOver() === c.id && dragCatId() !== c.id && dragCatId() !== null"
              (dragstart)="onCatDragStart($event, c)"
              (dragover)="onCatDragOver($event, c)"
              (drop)="onCatDrop($event, c)"
              (dragend)="onCatDragEnd()">
            <td class="drag-grip" title="Перетащите, чтобы изменить порядок">⋮⋮</td>
            @if (editingCat() === c.id) {
              <td>
                <div class="row" style="gap:6px; align-items:center">
                  <input [ngModel]="editCatName()" (ngModelChange)="editCatName.set($event)"
                    [readOnly]="!!c.protected"
                    [title]="c.protected ? 'Системную категорию нельзя переименовать' : ''"
                    (keyup.enter)="saveRename()" (keyup.escape)="editingCat.set(null)" />
                  <select class="pc-icon" title="Иконка" [ngModel]="editCatIcon()" (ngModelChange)="editCatIcon.set($event)">
                    <option value="">— без иконки —</option>
                    @for (ic of catalogIcons; track ic) {
                      <option [value]="ic" [disabled]="!!catIconOwner(ic, c.id)">{{ ic }}{{ catIconOwner(ic, c.id) ? ' — занята: ' + catIconOwner(ic, c.id) : '' }}</option>
                    }
                  </select>
                  <input class="pc-color" type="color" title="Фоновый цвет"
                    [ngModel]="editCatColor()" (ngModelChange)="editCatColor.set($event)" />
                </div>
              </td>
              <td class="num muted">{{ c.productCount }}</td>
              <td style="white-space:nowrap">
                <button class="btn sm primary" [disabled]="!editCatName().trim()" (click)="saveRename()">✓</button>
                <button class="btn sm" (click)="editingCat.set(null)">✕</button>
              </td>
            } @else {
              <td>
                <span class="cat-badge" [style.background]="c.color || '#eef2f7'">{{ c.icon || '·' }}</span>
                <b style="text-transform:capitalize">{{ c.name }}</b>
              </td>
              <td class="num muted">{{ c.productCount }}</td>
              <td style="white-space:nowrap">
                <button class="btn sm" (click)="startRename(c)"
                        [title]="c.protected ? 'Изменить иконку и цвет (имя заблокировано)' : 'Изменить'">✎</button>
                @if (c.protected) {
                  <button class="btn sm" disabled title="Системная категория — удаление запрещено">🔒</button>
                } @else {
                  <button class="btn sm danger" (click)="deleteCat(c)" title="Удалить">🗑</button>
                }
              </td>
            }
          </tr>
        } @empty { <tr class="empty"><td colspan="4">Категорий пока нет — добавьте первую</td></tr> }
      </table>
      <div class="row mt">
        <input style="max-width:240px" placeholder="Новая категория" [ngModel]="newCatName()"
          (ngModelChange)="newCatName.set($event)" (keyup.enter)="createCat()" />
        <select class="pc-icon" title="Иконка" [ngModel]="newCatIcon()" (ngModelChange)="newCatIcon.set($event)">
          <option value="">— без иконки —</option>
          @for (ic of catalogIcons; track ic) {
            <option [value]="ic" [disabled]="!!catIconOwner(ic, null)">{{ ic }}{{ catIconOwner(ic, null) ? ' — занята: ' + catIconOwner(ic, null) : '' }}</option>
          }
        </select>
        <input class="pc-color" type="color" title="Фоновый цвет"
          [ngModel]="newCatColor()" (ngModelChange)="newCatColor.set($event)" />
        <button class="btn sm primary" [disabled]="!newCatName().trim()" (click)="createCat()">+ Добавить</button>
      </div>
    </div>

    <!-- КАТАЛОГ ПРОДУКЦИИ -->
    <div id="settings-panel-catalogs" class="panel settings-section" role="tabpanel"
         aria-labelledby="settings-tab-catalogs" [hidden]="settingsTab() !== 'catalogs'">
      <h3>🥗 Каталог продукции</h3>
      <div class="muted" style="font-size:12px; margin-bottom:10px">
        Список предлагается при создании техкарты. При удалении каталога техкарты остаются, но без каталога.
        Порядок меняется перетаскиванием строк и общий для всех страниц.
      </div>
      @if (pcErr()) { <div class="err">{{ pcErr() }}</div> }
      @if (pcMsg()) { <div class="ok-msg">{{ pcMsg() }}</div> }
      <table class="tbl" aria-label="Каталоги продукции">
        <tr><th class="drag-grip" aria-label="Перетаскивание"></th><th>Каталог</th><th class="num">Техкарт</th><th></th></tr>
        @for (c of productCatalogs(); track c.id) {
          <tr class="row-drag"
              [attr.draggable]="editingPc() === c.id ? null : 'true'"
              [class.dragging]="dragPcId() === c.id"
              [class.drop-target]="dragPcOver() === c.id && dragPcId() !== c.id && dragPcId() !== null"
              (dragstart)="onPcDragStart($event, c)"
              (dragover)="onPcDragOver($event, c)"
              (drop)="onPcDrop($event, c)"
              (dragend)="onPcDragEnd()">
            <td class="drag-grip" title="Перетащите, чтобы изменить порядок">⋮⋮</td>
            @if (editingPc() === c.id) {
              <td>
                <div class="row" style="gap:6px; align-items:center">
                  <input [ngModel]="editPcName()" (ngModelChange)="editPcName.set($event)"
                    [readOnly]="!!c.protected"
                    [title]="c.protected ? 'Системный каталог нельзя переименовать' : ''"
                    (keyup.enter)="savePcRename()" (keyup.escape)="editingPc.set(null)" />
                  <select class="pc-icon" title="Иконка" [ngModel]="editPcIcon()" (ngModelChange)="editPcIcon.set($event)">
                    <option value="">— без иконки —</option>
                    @for (ic of catalogIcons; track ic) {
                      <option [value]="ic" [disabled]="!!iconOwner(ic, c.id)">{{ ic }}{{ iconOwner(ic, c.id) ? ' — занята: ' + iconOwner(ic, c.id) : '' }}</option>
                    }
                  </select>
                  <input class="pc-color" type="color" title="Фоновый цвет"
                    [ngModel]="editPcColor()" (ngModelChange)="editPcColor.set($event)" />
                </div>
              </td>
              <td class="num muted">{{ c.cardCount ?? 0 }}</td>
              <td style="white-space:nowrap">
                <button class="btn sm primary" [disabled]="!editPcName().trim()" (click)="savePcRename()">✓</button>
                <button class="btn sm" (click)="editingPc.set(null)">✕</button>
              </td>
            } @else {
              <td>
                <span class="cat-badge" [style.background]="c.color || '#eef2f7'">{{ c.icon || '·' }}</span>
                <b style="text-transform:capitalize">{{ c.name }}</b>
              </td>
              <td class="num muted">{{ c.cardCount ?? 0 }}</td>
              <td style="white-space:nowrap">
                <button class="btn sm" (click)="startPcRename(c)"
                        [title]="c.protected ? 'Изменить иконку и цвет (имя заблокировано)' : 'Изменить'">✎</button>
                @if (c.protected) {
                  <button class="btn sm" disabled title="Системный каталог — удаление запрещено">🔒</button>
                } @else {
                  <button class="btn sm danger" (click)="deletePc(c)" title="Удалить">🗑</button>
                }
              </td>
            }
          </tr>
        } @empty { <tr class="empty"><td colspan="4">Каталогов пока нет — добавьте первый</td></tr> }
      </table>
      <div class="row mt">
        <input style="max-width:240px" placeholder="Новый каталог" [ngModel]="newPcName()"
          (ngModelChange)="newPcName.set($event)" (keyup.enter)="createPc()" />
        <select class="pc-icon" title="Иконка" [ngModel]="newPcIcon()" (ngModelChange)="newPcIcon.set($event)">
          <option value="">— без иконки —</option>
          @for (ic of catalogIcons; track ic) {
            <option [value]="ic" [disabled]="!!iconOwner(ic, null)">{{ ic }}{{ iconOwner(ic, null) ? ' — занята: ' + iconOwner(ic, null) : '' }}</option>
          }
        </select>
        <input class="pc-color" type="color" title="Фоновый цвет"
          [ngModel]="newPcColor()" (ngModelChange)="newPcColor.set($event)" />
        <button class="btn sm primary" [disabled]="!newPcName().trim()" (click)="createPc()">+ Добавить</button>
      </div>
    </div>

    <!-- ТАРА -->
    <div id="settings-panel-tare" class="panel settings-section" role="tabpanel"
         aria-labelledby="settings-tab-tare" [hidden]="settingsTab() !== 'tare'">
      <h3>🫙 Тара</h3>
      <div class="muted" style="font-size:12px; margin-bottom:10px">
        Фото, цена и учёт тары: банки, крышки, пакеты, контейнеры. Правка карточки — кнопкой ✎ в строке.
      </div>
      @if (settingsTab() === 'tare') { <app-tare-stock /> }
    </div>

    <!-- СИНХРОНИЗАЦИЯ EXCEL -->
    <div id="settings-panel-excel" class="panel settings-section" role="tabpanel"
         aria-labelledby="settings-tab-excel" [hidden]="settingsTab() !== 'excel'">
      <h3>📄 Синхронизация Excel</h3>
      <div class="muted" style="font-size:12px">
        Таблица «Микс Маркт Гастро» из Google Sheets: скачанные листы хранятся в отдельной базе
        данных и показываются здесь со всеми листами. Позиции сопоставляются с фасовками продукции
        по названию — локальный ID стоит в колонке ID между A и B, а минимальный заказ связанной
        фасовки — в колонке Min Заказ(local) прямо перед колонкой Min Заказ (её место зависит от листа).
        В заголовках колонок магазинов после Min Заказ подписан локальный ID магазина.
      </div>
      @if (sheetErr()) { <div class="err">{{ sheetErr() }}</div> }
      @if (sheetMsg()) { <div class="ok-msg">{{ sheetMsg() }}</div> }
      <div class="excel-sync">
        <div class="excel-sync-info">
          <b>Google-таблица «Микс Маркт Гастро»</b>
          <span>Документ читается сервисным аккаунтом Google (credentials.json) только на чтение.
            Кнопка «Синхронизировать» заменяет сохранённые в отдельной базе листы свежими данными из
            Google — все листы сразу.</span>
        </div>
        <button class="btn primary" (click)="syncSheet()" [disabled]="sheetBusy()">
          {{ sheetBusy() ? 'Скачиваем…' : '🔄 Синхронизировать' }}
        </button>
      </div>
      <div class="excel-sync">
        <div class="excel-sync-info">
          <b>Автообновление таблицы</b>
          <span>
            Как часто сервер сам скачивает Google-таблицу и сравнивает листы с прошлым состоянием.
            Изменения попадают в «Изменения таблицы» и в уведомления, а заказы на изменённые дни
            сразу сохраняются в базу — как кнопка «Синхронизировать историю». 0 — только по кнопке.
          </span>
        </div>
        <label class="delivery-cutoff-field">
          <input type="number" min="0" max="1440" step="1" inputmode="numeric"
                 aria-label="Интервал обновления таблицы, минут"
                 [ngModel]="sheetMinutes()" (ngModelChange)="sheetMinutes.set($event)"
                 [disabled]="sheetSaving()" />
          <span>мин</span>
        </label>
        <button class="btn sm primary" (click)="saveSheetMinutes()"
                [disabled]="sheetSaving() || sheetMinutes() === null">Сохранить</button>
        @if (sheetPolicyErr()) { <span class="delivery-cutoff-err" role="alert">{{ sheetPolicyErr() }}</span> }
        @else if (sheetPolicyMsg()) { <span class="delivery-cutoff-ok" role="status">{{ sheetPolicyMsg() }}</span> }
      </div>
      <div class="excel-sync excel-history">
        <div class="excel-sync-info">
          <b>История заказов из листов</b>
          <span>Кнопка «Синхронизировать историю» раскладывает сохранённые листы по магазинам и датам
            и записывает заказы в архив. При включённом автообновлении это происходит само — для дней,
            которые изменились в таблице. Повторный запуск обновляет те же заказы. Количество в клетке
            листа — в единице строки «Ед-ца изм-я»: кг/л пересчитываются в упаковки по весу фасовки,
            «порц» — уже упаковки, остаток дроби округляется вверх. Листы без даты и копии пропускаются.</span>
        </div>
        <button class="btn" (click)="syncHistory()" [disabled]="sheetBusy() || historyBusy() || !sheetDoc()">
          {{ historyBusy() ? 'Импортируем…' : '📥 Синхронизировать историю' }}
        </button>
      </div>

      @if (sheetDoc(); as doc) {
        <div class="excel-doc">
          <div class="excel-doc-bar">
            <span class="excel-doc-name">📄 {{ doc.title }}</span>
            <span class="muted">Листов: {{ sheetTabs().length }} · скачано {{ sheetLoadedLabel() }}</span>
            <a [href]="doc.url" target="_blank" rel="noopener">Открыть в Google Sheets ↗</a>
          </div>
          @if (doc.unmatched.length) {
            <div class="sheet-unmatched">
              <b>Не найдено в фасовках ({{ doc.unmatched.length }}):</b>
              {{ doc.unmatched.join(', ') }}
            </div>
          }
          @if (sheetActive(); as sheet) {
            <div class="excel-grid-wrap" role="region" [attr.aria-label]="'Лист ' + sheet.name" tabindex="0">
              <table class="excel-grid">
                <thead>
                  <tr>
                    <th class="corner" aria-hidden="true"></th>
                    @for (column of sheetColumns(); track $index) {
                      @if ($index === 1) {
                        <th class="link-col">ID</th>
                        <th class="local-name">localName</th>
                      }
                      <th class="col-letter">{{ excelColumn($index) }}</th>
                    }
                  </tr>
                </thead>
                <tbody>
                  @for (row of sheet.rows; track $index; let rowIndex = $index) {
                    <tr>
                      <th class="row-num">{{ rowIndex + 1 }}</th>
                      @for (cell of row; track $index) {
                        @if ($index === 1) {                          @if (sheetLink(rowIndex); as id) {
                            <td class="link-id">{{ id }}</td>
                            <td class="local-name">
                              {{ sheetLocalName(rowIndex) || '—' }}
                              @if (sheetLinkPrice(rowIndex); as price) { <span class="link-price">{{ price }}</span> }
                              @if (sheetLinkAvailable(rowIndex) === false) { <span class="link-off">не в продаже</span> }
                              <button type="button" class="link-edit" title="Изменить или снять сопоставление"
                                      (click)="openLinkPicker($event, rowIndex)">✎</button>
                            </td>
                          } @else if (sheetMiss(rowIndex)) {
                            <td class="link-pick" colspan="2">
                              <button type="button" (click)="openLinkPicker($event, rowIndex)">🔍 Сопоставить…</button>
                            </td>
                          } @else {
                            <td class="link-id miss"></td>
                            <td class="local-name miss"></td>
                          }
                        }
                        <td [class.num]="isNumber(cell)">
                          {{ cell }}
                          @if (sheetStoreId(rowIndex, $index); as storeId) {
                            <span class="store-id" title="ID магазина в системе">{{ storeId }}</span>
                          }
                        </td>
                      }
                    </tr>
                  } @empty {
                    <tr><td class="no-rows" [attr.colspan]="sheetColumns().length + 3">Пустой лист — данных нет</td></tr>
                  }
                </tbody>
              </table>
            </div>
            <div class="excel-tabs-bar">
              <button type="button" class="tabs-arrow" aria-label="Прокрутить вкладки влево" (click)="scrollTabsBy(-1)">‹</button>
              <div class="excel-tabs" #sheetTabsStrip role="tablist" aria-label="Листы документа">
                @for (item of sheetTabs(); track item.name) {
                  <button type="button" role="tab" [class.on]="item.name === sheet.name"
                          [attr.aria-selected]="item.name === sheet.name"
                          [attr.title]="item.misses.length ? 'Нераспознанных блюд: ' + item.misses.length : null"
                          (click)="openSheet(item.name, $event)">{{ item.name }}@if (item.misses.length) {<span class="tab-badge">{{ item.misses.length }}</span>}</button>
                }
              </div>
              <button type="button" class="tabs-arrow" aria-label="Прокрутить вкладки вправо" (click)="scrollTabsBy(1)">›</button>
            </div>
            @if (linkTarget(); as target) {
              <div class="link-scrim" (click)="closeLinkPicker()"></div>
              <div class="link-pop" [style.left.px]="target.x" [style.top.px]="target.y"
                   role="dialog" aria-label="Сопоставление с фасовкой">
                <div class="link-pop-head">
                  <div>
                    <b>Сопоставить позицию</b>
                    <span>Строка {{ target.row + 1 }} · «{{ target.rowName }}»</span>
                  </div>
                  <button type="button" class="link-pop-x" aria-label="Закрыть" (click)="closeLinkPicker()">✕</button>
                </div>
                <div class="link-search">
                  <input autofocus [ngModel]="linkQuery()" (ngModelChange)="linkQuery.set($event)"
                         (keydown.escape)="closeLinkPicker()" placeholder="Поиск: название или каталог…" />
                </div>
                <div class="link-list">
                  @for (o of linkVisible(); track o.id) {
                    <button type="button" class="link-opt" [class.on]="o.id === target.packagingId"
                            [disabled]="linkSaving()" (click)="pickLink(o)">
                      <span class="lo-main">
                        <span class="lo-name">{{ o.label }}</span>
                        @if (o.price) { <span class="lo-price">{{ o.price }}</span> }
                      </span>
                      <span class="lo-sub">
                        @if (o.group) { <span>{{ o.group }}</span> }
                        @if (o.unit) { <span class="lo-unit">{{ o.unit }}</span> }
                        @if (o.note) { <span class="lo-note">{{ o.note }}</span> }
                      </span>
                    </button>
                  } @empty {
                    <p class="link-empty">Ничего не найдено — попробуйте другое название</p>
                  }
                </div>
                <div class="link-foot">Найдено {{ linkVisible().length }} из {{ linkOptions().length }}</div>
                @if (target.packagingId != null) {
                  <button type="button" class="link-unset" [disabled]="linkSaving()" (click)="clearLink()">
                    Снять сопоставление
                  </button>
                }
              </div>
            }
          }
        </div>
      } @else {
        <div class="muted" style="font-size:12px; margin-top:12px">
          Таблица ещё не загружена — нажмите «Синхронизировать», и данные листов сохранятся в отдельной базе.
        </div>
      }
    </div>

    <!-- АУДИТ -->
    <div id="settings-panel-labels" class="panel settings-section" role="tabpanel"
         aria-labelledby="settings-tab-labels" [hidden]="settingsTab() !== 'labels'">
      <div class="labels-head">
        <div>
          <h2>🏷️ Наклейки</h2>
          <p>Этикетки для печати: откройте для просмотра или скачайте PDF в исходном размере.</p>
        </div>
        @if (labels().length) { <span class="pill gray">{{ labels().length }} файлов</span> }
      </div>

      @if (labelsLoading()) { <p class="muted">Загружаем наклейки…</p> }
      @if (labelsErr()) { <div class="err">{{ labelsErr() }}</div> }

      @for (g of labelGroups(); track g.title) {
        <div class="labels-group">
          <h3>{{ g.title }}</h3>
          <div class="labels-grid">
            @for (l of g.items; track l.file) {
              <article class="label-card">
                <button type="button" class="label-cover" (click)="openLabel(l)"
                        [attr.aria-label]="'Открыть ' + l.title">
                  <span class="label-glyph">🏷️</span>
                  <span class="label-name">{{ l.title }}</span>
                  <span class="label-dim">{{ l.dimensions }}</span>
                </button>
                <div class="label-foot">
                  <span class="label-size">{{ l.sizeMb }} МБ</span>
                  <div class="label-actions">
                    <button type="button" class="btn sm" (click)="openLabel(l)">Просмотр</button>
                    <a class="btn sm" [href]="labelUrl(l)" [attr.download]="l.original">Скачать</a>
                  </div>
                </div>
              </article>
            }
          </div>
        </div>
      } @empty {
        @if (!labelsLoading() && !labelsErr()) { <p class="muted">Наклеек пока нет.</p> }
      }

      @if (labelPreview(); as p) {
        <div class="label-backdrop" (click)="closeLabel()"></div>
        <div class="label-modal" role="dialog" aria-modal="true" [attr.aria-label]="'Наклейка ' + p.title">
          <div class="label-modal-head">
            <div>
              <b>{{ p.title }}</b>
              <span>{{ p.dimensions }} · {{ p.sizeMb }} МБ</span>
            </div>
            <div class="label-modal-actions">
              <a class="btn sm" [href]="labelUrl(p)" [attr.download]="p.original">Скачать</a>
              <a class="btn sm" [href]="labelUrl(p)" target="_blank" rel="noopener">В новой вкладке</a>
              <button type="button" class="label-modal-x" (click)="closeLabel()" aria-label="Закрыть">×</button>
            </div>
          </div>
          <iframe class="label-frame" [src]="labelSafeUrl(p)" [title]="p.title"></iframe>
        </div>
      }
    </div>

    <div id="settings-panel-audit" class="panel settings-section" role="tabpanel"
         aria-labelledby="settings-tab-audit" [hidden]="settingsTab() !== 'audit'">
      <app-audit />
    </div>
      </div>
    </div>

  `,
})
export class SettingsComponent implements OnInit {
  private api = inject(ApiService);
  private destroyRef = inject(DestroyRef);
  private sanitizer = inject(DomSanitizer);
  private calendarRequest?: Subscription;
  private calendarAnchor = new Date();
  private monthFormat = new Intl.DateTimeFormat('ru-RU', { month: 'long', year: 'numeric' });
  private dayFormat = new Intl.DateTimeFormat('ru-RU', { weekday: 'long', day: 'numeric', month: 'long', year: 'numeric' });
  private shortDayFormat = new Intl.DateTimeFormat('ru-RU', { weekday: 'short', day: 'numeric', month: 'short' });

  /** Верхнее меню настроек: одна вкладка — один раздел, как в браузере. */
  settingsTab = signal<SettingsTab>('delivery');

  readonly settingsTabs: TabItem[] = [
    { id: 'delivery', label: 'Доставки', icon: '📅', group: 'Документы', buttonId: 'settings-tab-delivery', panelId: 'settings-panel-delivery' },
    { id: 'production', label: 'Реквизиты', icon: '🏭', hint: 'Реквизиты производства', group: 'Документы', buttonId: 'settings-tab-production', panelId: 'settings-panel-production' },
    { id: 'expiry', label: 'Сроки годности', icon: '⏳', hint: 'Сроки готовой продукции', group: 'Документы', buttonId: 'settings-tab-expiry', panelId: 'settings-panel-expiry' },
    { id: 'labels', label: 'Наклейки', icon: '🏷️', group: 'Документы', buttonId: 'settings-tab-labels', panelId: 'settings-panel-labels' },
    { id: 'currency', label: 'Валюта', icon: '💱', group: 'Цены и затраты', buttonId: 'settings-tab-currency', panelId: 'settings-panel-currency' },
    { id: 'labor', label: 'Труд', hint: 'Труд и зарплата', group: 'Цены и затраты', buttonId: 'settings-tab-labor', panelId: 'settings-panel-labor' },
    { id: 'overheads', label: 'Расходы', hint: 'Расходы производства', group: 'Цены и затраты', buttonId: 'settings-tab-overheads', panelId: 'settings-panel-overheads' },
    { id: 'categories', label: 'Категории', icon: '📦', hint: 'Категории склада', group: 'Справочники', buttonId: 'settings-tab-categories', panelId: 'settings-panel-categories' },
    { id: 'catalogs', label: 'Каталоги', icon: '🥗', hint: 'Каталоги продукции', group: 'Справочники', buttonId: 'settings-tab-catalogs', panelId: 'settings-panel-catalogs' },
    { id: 'tare', label: 'Тара', icon: '🫙', group: 'Справочники', buttonId: 'settings-tab-tare', panelId: 'settings-panel-tare' },
    { id: 'gpt', label: 'GPT', icon: '🤖', hint: 'GPT и прокси', group: 'Интеграции', buttonId: 'settings-tab-gpt', panelId: 'settings-panel-gpt' },
    { id: 'excel', label: 'Excel', icon: '📄', hint: 'Синхронизация Excel', group: 'Интеграции', buttonId: 'settings-tab-excel', panelId: 'settings-panel-excel' },
    { id: 'qoder', label: 'Qoder', icon: '💬', hint: 'Чат с Qoder', group: 'Интеграции', buttonId: 'settings-tab-qoder', panelId: 'settings-panel-qoder' },
    { id: 'audit', label: 'Аудит', icon: '📜', hint: 'Журнал действий', buttonId: 'settings-tab-audit', panelId: 'settings-panel-audit' },
  ];

  openSettingsTab(id: string): void {
    const tab = id as SettingsTab;
    this.settingsTab.set(tab);
    if (tab !== 'labels') this.labelPreview.set(null);
    if (tab === 'excel') this.loadSheet();
    if (tab === 'labels') this.loadLabels();
    if (tab === 'production') this.loadProduction();
    if (tab === 'expiry') this.loadFinishedExpiry();
    if (tab === 'labor') this.loadLaborPolicy();
    if (tab === 'overheads') this.loadOverheads();
  }

  // ---- наклейки на товары ----
  readonly labels = signal<LabelItem[]>([]);
  readonly labelsLoading = signal(false);
  readonly labelsErr = signal('');
  readonly labelPreview = signal<LabelItem | null>(null);
  readonly labelGroups = computed(() => {
    const map = new Map<string, LabelItem[]>();
    for (const item of this.labels()) {
      if (!map.has(item.group)) map.set(item.group, []);
      map.get(item.group)!.push(item);
    }
    return [...map.entries()].map(([title, items]) => ({ title, items }));
  });

  loadLabels(): void {
    if (this.labelsLoading() || this.labels().length) return;
    this.labelsLoading.set(true);
    this.labelsErr.set('');
    this.api.labelsManifest$().pipe(
      finalize(() => this.labelsLoading.set(false)),
      takeUntilDestroyed(this.destroyRef),
    ).subscribe({
      next: (doc) => this.labels.set(doc.items ?? []),
      error: (e) => this.labelsErr.set(`Не удалось загрузить наклейки: ${httpErr(e)}`),
    });
  }

  labelUrl(item: LabelItem): string {
    return `/labels/${encodeURIComponent(item.file)}`;
  }

  labelSafeUrl(item: LabelItem): SafeResourceUrl {
    return this.sanitizer.bypassSecurityTrustResourceUrl(this.labelUrl(item));
  }

  openLabel(item: LabelItem): void {
    this.labelPreview.set(item);
  }

  closeLabel(): void {
    this.labelPreview.set(null);
  }

  // ---- синхронизация Excel: сохранённые листы Google-таблицы из отдельной базы ----
  readonly sheetDoc = signal<GoogleSheet | null>(null);
  /** Имя открытого листа; пусто — показывается первый. */
  sheetTab = signal('');
  private readonly sheetTabsRef = viewChild<ElementRef<HTMLElement>>('sheetTabsStrip');
  sheetBusy = signal(false);
  /** Импорт истории заказов из листов — отдельный счётчик, чтобы кнопки не блокировали друг друга. */
  historyBusy = signal(false);
  sheetErr = signal('');
  sheetMsg = signal('');
  private sheetFormat = new Intl.DateTimeFormat('ru-RU', { dateStyle: 'short', timeStyle: 'medium' });

  readonly sheetTabs = computed(() => this.sheetDoc()?.tabs ?? []);
  readonly sheetActive = computed(() => {
    const tabs = this.sheetTabs();
    return tabs.find((tab) => tab.name === this.sheetTab()) ?? tabs[0] ?? null;
  });

  /**
   * Вкладка, ближайшая к сегодняшнему дню. Имена листов — «21.11», «5.11», «28,11»;
   * год в имени не указан, а история заказов начинается с 2025 года. Поэтому идём
   * по листам в порядке вкладок и набавляем год при переходе через декабрь → январь.
   * Копии («22.11 (копия)») и служебные листы пропускаем.
   */
  private defaultSheetTab(tabs: GoogleSheet['tabs']): string {
    const startYear = 2025;
    const today = new Date();
    today.setHours(0, 0, 0, 0);
    let year = startYear;
    let prevKey = 0;
    let prevMonth = 0;
    let bestName = '';
    let bestDiff = Number.POSITIVE_INFINITY;
    let bestFuture = false;
    for (const tab of tabs) {
      const name = String(tab.name).trim();
      if (/копия/i.test(name)) continue;
      const m = name.match(/^(\d{1,2})\s*[.,]\s*(\d{1,2})$/);
      if (!m) continue;
      const day = Number(m[1]);
      const month = Number(m[2]);
      if (day < 1 || day > 31 || month < 1 || month > 12) continue;
      const key = month * 100 + day;
      // Год меняется только на стыке декабрь → январь; одиночные вкладки,
      // вставленные не по порядку (например, 07.03 после 21.03), год не сдвигают.
      if (prevKey && key < prevKey && prevMonth >= 10 && month <= 3) year += 1;
      prevKey = key;
      prevMonth = month;
      const date = new Date(year, month - 1, day);
      if (date.getDate() !== day || date.getMonth() !== month - 1) continue;
      const diff = Math.abs(date.getTime() - today.getTime());
      const future = date.getTime() >= today.getTime();
      if (diff < bestDiff || (diff === bestDiff && future && !bestFuture)) {
        bestName = tab.name;
        bestDiff = diff;
        bestFuture = future;
      }
    }
    return bestName || tabs[0]?.name || '';
  }
  /** Колонки рисуются по ширине листа, даже если строк нет. */
  readonly sheetColumns = computed(() => Array.from({ length: this.sheetActive()?.width ?? 0 }));
  /** Строка заголовков листа: ищем «Min Заказ» среди первых строк. */
  private readonly sheetMinHeader = computed(() => {
    const rows = this.sheetActive()?.rows ?? [];
    for (let row = 0; row < Math.min(rows.length, 10); row++) {
      const column = rows[row].findIndex((cell) => /min\.?\s*заказ/i.test(cell) && cell.trim().length <= 24);
      if (column >= 0) return { row, column };
    }
    return null;
  });
  /** Колонка листа с заголовком «Min Заказ» нужна только для поиска колонок магазинов. */
  readonly sheetLoadedLabel = computed(() => {
    const loadedAt = this.sheetDoc()?.loadedAt;
    return loadedAt ? this.sheetFormat.format(new Date(loadedAt)) : '';
  });

  excelColumn(index: number): string {
    let number = index + 1;
    let letters = '';
    while (number > 0) {
      const rest = (number - 1) % 26;
      letters = String.fromCharCode(65 + rest) + letters;
      number = Math.floor((number - 1) / 26);
    }
    return letters;
  }

  /** Значения из Google приходят строками — числа выравниваем по правому краю. */
  isNumber(value: string): boolean {
    return /^-?\d+([.,]\d+)?$/.test(value.trim());
  }

  /** Локальный id фасовки для строки листа; null — позиция не сопоставлена. */
  sheetLink(rowIndex: number): number | null {
    return this.sheetActive()?.links?.[rowIndex] ?? null;
  }

  /** Название продукции (техкарта + фасовка) для строки листа; null — позиция не сопоставлена. */
  sheetLocalName(rowIndex: number): string | null {
    return this.sheetActive()?.names?.[rowIndex] ?? null;
  }

  /** Минимальный заказ связанной фасовки; null — позиция не сопоставлена. */
  private sheetLinkPackaging(rowIndex: number): LinkPackaging | null {
    const id = this.sheetLink(rowIndex);
    return id === null ? null : this.linkPackages().find((pk) => pk.id === id) ?? null;
  }

  /** Цена связанной фасовки — именно она попадёт в заказ. */
  sheetLinkPrice(rowIndex: number): string {
    const pk = this.sheetLinkPackaging(rowIndex);
    return pk ? fmtMoney(pk.price) : '';
  }

  /** Доступна ли связанная фасовка к заказу; null — позиция не сопоставлена. */
  sheetLinkAvailable(rowIndex: number): boolean | null {
    return this.sheetLinkPackaging(rowIndex)?.available ?? null;
  }

  /** Позиция листа без продукции — в её ячейке вместо пустого поля показываем выбор. */
  sheetMiss(rowIndex: number): boolean {
    return this.sheetActive()?.misses?.includes(rowIndex) ?? false;
  }

  // ---- магазины: локальный ID в заголовках колонок заказов ----
  readonly stores = signal<PointCard[]>([]);
  private storesRequested = false;

  /** Местные магазины нужны для подписи ID в шапке колонок листа. */
  private ensureStores(): void {
    if (this.storesRequested) return;
    this.storesRequested = true;
    this.api.points$().pipe(takeUntilDestroyed(this.destroyRef)).subscribe({
      next: (v) => this.stores.set(v),
      error: () => undefined,
    });
  }

  /** ID магазина для ячейки-заголовка колонки: «103» или «Mix 38103». */
  sheetStoreId(rowIndex: number, column: number): number | null {
    const header = this.sheetMinHeader();
    if (!header || rowIndex !== header.row || column <= header.column) return null;
    return this.storeIdForHeader(this.sheetActive()?.rows[rowIndex]?.[column] ?? '');
  }

  private storeIdForHeader(value: string): number | null {
    const text = value.trim().toLowerCase().replace(/\s+/g, '');
    if (!text) return null;
    for (const store of this.stores()) {
      if (store.code.trim().toLowerCase().replace(/\s+/g, '') === text) return store.id;
    }
    // Короткий заголовок «103» — хвост кода «Mix 38103».
    if (!/^\d+$/.test(text)) return null;
    for (const store of this.stores()) {
      const digits = store.code.match(/\d+$/)?.[0] ?? '';
      if (digits.endsWith(text)) return store.id;
    }
    return null;
  }

  // ---- ручное сопоставление строки листа с фасовкой ----
  readonly linkTarget = signal<{
    tab: string;
    row: number;
    rowName: string;
    packagingId: number | null;
    x: number;
    y: number;
  } | null>(null);
  readonly linkSaving = signal(false);
  readonly linkQuery = signal('');
  readonly linkPackages = signal<LinkPackaging[]>([]);
  private cardsRequested = false;

  readonly linkVisible = computed<PickOption[]>(() => {
    const q = this.linkQuery().trim().toLowerCase();
    if (!q) return this.linkOptions();
    return this.linkOptions().filter((o) =>
      `${o.label} ${o.group ?? ''}`.toLowerCase().includes(q)
    );
  });

  readonly linkOptions = computed<PickOption[]>(() =>
    this.linkPackages()
      .map((pk) => ({
        id: pk.id,
        label: packagingLabel(pk.nodeName, fmtQty(pk.qtyBase, pk.unitCode)),
        unit: fmtQty(pk.qtyBase, pk.unitCode),
        price: fmtMoney(pk.price),
        note: pk.available ? undefined : 'не в продаже',
        group: pk.catalogName ?? undefined,
      }))
      .sort((a, b) => a.label.localeCompare(b.label, 'ru'))
  );

  /** Список фасовок карты грузим один раз — только когда он реально понадобился. */
  private ensureCards(): void {
    if (this.cardsRequested) return;
    this.cardsRequested = true;
    this.api.sheetSkus$().pipe(takeUntilDestroyed(this.destroyRef)).subscribe({
      next: (packagings) => this.linkPackages.set(packagings),
      error: (e) => {
        this.cardsRequested = false;
        this.sheetErr.set(`Не удалось загрузить продукцию: ${httpErr(e)}`);
      },
    });
  }

  openLinkPicker(event: Event, rowIndex: number): void {
    const sheet = this.sheetActive();
    if (!sheet) return;
    const rowName = (sheet.rows[rowIndex]?.[1] ?? '').trim();
    if (!rowName) return;
    this.ensureCards();
    this.linkQuery.set('');
    const rect = (event.currentTarget as HTMLElement).getBoundingClientRect();
    const vw = window.innerWidth;
    const vh = window.innerHeight;
    const width = Math.min(430, vw - 16);
    const maxH = Math.min(560, Math.floor(vh * 0.72));
    const below = rect.bottom + 6;
    const above = rect.top - maxH - 6;
    let y = below + maxH <= vh - 8 ? below : above;
    y = Math.max(8, Math.min(y, Math.max(8, vh - maxH - 8)));
    this.linkTarget.set({
      tab: sheet.name,
      row: rowIndex,
      rowName,
      packagingId: sheet.links?.[rowIndex] ?? null,
      x: Math.max(8, Math.min(rect.left, vw - width - 8)),
      y,
    });
  }

  closeLinkPicker(): void {
    this.linkTarget.set(null);
    this.linkQuery.set('');
  }

  pickLink(option: PickOption): void {
    const target = this.linkTarget();
    if (!target || this.linkSaving()) return;
    this.linkSaving.set(true);
    this.api.linkGoogleSheetRow$(target.tab, target.row, option.id).pipe(
      finalize(() => this.linkSaving.set(false)),
      takeUntilDestroyed(this.destroyRef),
    ).subscribe({
      next: () => {
        this.updateLink(target.tab, target.row, option.id, option.label);
        this.closeLinkPicker();
      },
      error: (e) => this.sheetErr.set(`Не удалось сохранить сопоставление: ${httpErr(e)}`),
    });
  }

  clearLink(): void {
    const target = this.linkTarget();
    if (!target || this.linkSaving()) return;
    this.linkSaving.set(true);
    this.api.linkGoogleSheetRow$(target.tab, target.row, null).pipe(
      finalize(() => this.linkSaving.set(false)),
      takeUntilDestroyed(this.destroyRef),
    ).subscribe({
      next: () => {
        this.updateLink(target.tab, target.row, null, null);
        this.closeLinkPicker();
      },
      error: (e) => this.sheetErr.set(`Не удалось снять сопоставление: ${httpErr(e)}`),
    });
  }

  /** Локально повторяем ответ сервера: ID, название и счётчик непознанного во вкладке. */
  private updateLink(tabName: string, rowIndex: number, id: number | null, name: string | null): void {
    this.sheetDoc.update((doc) => doc ? {
      ...doc,
      tabs: doc.tabs.map((tab) => {
        if (tab.name !== tabName) return tab;
        const links = tab.links.map((value, index) => (index === rowIndex ? id : value));
        const names = tab.names.map((value, index) => (index === rowIndex ? name : value));
        const misses = id === null
          ? (tab.misses.includes(rowIndex) ? tab.misses : [...tab.misses, rowIndex].sort((a, b) => a - b))
          : tab.misses.filter((index) => index !== rowIndex);
        return { ...tab, links, names, misses };
      }),
    } : doc);
  }

  /** Сохранённая таблица из отдельной базы: открытие вкладки показывает её без запроса к Google. */
  loadSheet(): void {
    if (this.sheetBusy()) return;
    this.ensureCards();
    this.ensureStores();
    this.sheetBusy.set(true);
    this.sheetErr.set('');
    this.sheetMsg.set('');
    this.api.googleSheet$().pipe(
      finalize(() => this.sheetBusy.set(false)),
      takeUntilDestroyed(this.destroyRef),
    ).subscribe({
      next: (doc) => {
        this.sheetDoc.set(doc);
        const current = this.sheetTab();
        this.sheetTab.set(
          doc?.tabs.some((tab) => tab.name === current) ? current : this.defaultSheetTab(doc?.tabs ?? [])
        );
        setTimeout(() => this.revealActiveTab(), 0);
      },
      error: (e) => this.sheetErr.set(`Не удалось загрузить сохранённую таблицу: ${httpErr(e)}`),
    });
  }

  /** Переключение листа: общая прокрутка сетки сбрасывается к началу. */
  openSheet(name: string, event: Event): void {
    this.sheetTab.set(name);
    const wrap = (event.currentTarget as HTMLElement).closest('.excel-doc')?.querySelector('.excel-grid-wrap');
    if (wrap) {
      wrap.scrollTop = 0;
      wrap.scrollLeft = 0;
    }
    setTimeout(() => this.revealActiveTab(), 0);
  }

  /** Горизонтальная прокрутка ленты листов стрелками. */
  scrollTabsBy(direction: 1 | -1): void {
    const el = this.sheetTabsRef()?.nativeElement;
    if (!el) return;
    el.scrollBy({ left: direction * Math.max(180, el.clientWidth * 0.7), behavior: 'smooth' });
  }

  /** Активная вкладка всегда видна: лента прокручивается к ней по центру. */
  private revealActiveTab(): void {
    const el = this.sheetTabsRef()?.nativeElement;
    if (!el) return;
    const active = el.querySelector<HTMLElement>('button.on');
    if (!active) return;
    const wrapRect = el.getBoundingClientRect();
    const activeRect = active.getBoundingClientRect();
    const delta = activeRect.left - wrapRect.left - (wrapRect.width - activeRect.width) / 2;
    el.scrollBy({ left: delta, behavior: 'smooth' });
  }

  /** «Синхронизировать»: скачать таблицу заново и заменить сохранённые листы в отдельной базе. */
  syncSheet(): void {
    if (this.sheetBusy()) return;
    this.sheetBusy.set(true);
    this.sheetErr.set('');
    this.sheetMsg.set('');
    this.api.syncGoogleSheet$().pipe(
      finalize(() => this.sheetBusy.set(false)),
      takeUntilDestroyed(this.destroyRef),
    ).subscribe({
      next: (doc) => {
        this.sheetDoc.set(doc);
        const current = this.sheetTab();
        this.sheetTab.set(
          doc.tabs.some((tab) => tab.name === current) ? current : this.defaultSheetTab(doc.tabs)
        );
        const matched = new Set<string>();
        for (const tab of doc.tabs) {
          tab.rows.forEach((row, index) => {
            if (tab.links?.[index] != null) matched.add((row[1] ?? '').trim());
          });
        }
        this.sheetMsg.set(`Таблица обновлена: листов ${doc.tabs.length} · сопоставлено ${matched.size} из ${matched.size + doc.unmatched.length}`);
        setTimeout(() => this.revealActiveTab(), 0);
      },
      error: (e) => this.sheetErr.set(`Не удалось синхронизировать: ${httpErr(e)}`),
    });
  }

  /** «Синхронизировать историю»: разложить сохранённые листы по магазинам и датам в архив заказов. */
  syncHistory(): void {
    if (this.sheetBusy() || this.historyBusy()) return;
    this.historyBusy.set(true);
    this.sheetErr.set('');
    this.sheetMsg.set('');
    this.api.syncOrderHistory$().pipe(
      finalize(() => this.historyBusy.set(false)),
      takeUntilDestroyed(this.destroyRef),
    ).subscribe({
      next: (result: OrderHistoryResult) => {
        const range = result.from && result.to ? ` (${isoDateLabel(result.from)} — ${isoDateLabel(result.to)})` : '';
        const rounded = result.rounded ? ` · округлено дробных: ${result.rounded}` : '';
        this.sheetMsg.set(`История заказов загружена: дат ${result.dates}${range} · заказов ${result.orders} · позиций ${result.positions}${rounded}`);
      },
      error: (e) => this.sheetErr.set(`Не удалось синхронизировать историю: ${httpErr(e)}`),
    });
  }

  readonly calendarToday = signal(calendarDate(this.calendarAnchor));
  readonly calendarWeekdays = ['Пн', 'Вт', 'Ср', 'Чт', 'Пт', 'Сб', 'Вс'];
  calendarOffset = signal(0);
  calendarLoading = signal(false);
  calendarReady = signal(false);
  calendarSaving = signal(new Set<string>());
  calendarErr = signal('');
  calendarMsg = signal('');
  deliveryDates = signal(new Set<string>());
  /** Ограничения по магазинам: дата → id в порядке списка (только заданные даты). */
  calendarStores = signal<Record<string, number[]>>({});
  /** Активные магазины для меню выбора магазинов доставки. */
  storePickerPoints = signal<PointCard[]>([]);
  storePopover = signal<DeliveryStoresPopover | null>(null);
  storePopoverSaving = signal(false);
  storePopoverErr = signal('');
  dragStoreId = signal<number | null>(null);
  calendarMonths = computed(() => Array.from({ length: 3 }, (_, index) => {
    const first = new Date(this.calendarAnchor.getFullYear(), this.calendarAnchor.getMonth() + this.calendarOffset() + index, 1, 12);
    const year = first.getFullYear();
    const month = first.getMonth();
    const offset = (first.getDay() + 6) % 7;
    const last = new Date(year, month + 1, 0, 12);
    const days: (DeliveryDay | null)[] = Array.from({ length: 42 }, (_, cell) => {
      const number = cell - offset + 1;
      if (number < 1 || number > last.getDate()) return null;
      const date = new Date(year, month, number, 12);
      return { date: calendarDate(date), number, label: this.dayFormat.format(date), weekend: cell % 7 >= 5 };
    });
    return { key: calendarDate(first).slice(0, 7), label: this.monthFormat.format(first), first: calendarDate(first), last: calendarDate(last), days };
  }));

  // ---- правило повторяющихся доставок: живёт в отдельных настройках БД ----
  readonly ruleWeekdayNames = ['понедельник', 'вторник', 'среда', 'четверг', 'пятница', 'суббота', 'воскресенье'];
  readonly ruleMonthDayOptions = Array.from({ length: 31 }, (_, index) => index + 1);
  deliveryTab = signal<'calendar' | 'week' | 'month'>('calendar');
  ruleWeekdays = signal<number[]>([]);
  ruleMonthDays = signal<number[]>([]);
  ruleSaving = signal(false);
  ruleErr = signal('');
  ruleMsg = signal('');

  // ---- срок приёма заказа магазина: часы до конца дня доставки ----
  cutoffHours = signal<number | null>(null);
  cutoffSaving = signal(false);
  cutoffErr = signal('');
  cutoffMsg = signal('');

  // ---- фиксация документов: время выписки Otpremnica ----
  // ---- труд и зарплата ----
  laborSalary = signal<number | null>(null);
  laborSaving = signal(false);
  laborErr = signal('');
  laborMsg = signal('');
  readonly laborMonthlyHours = (40 * 52) / 12;
  readonly laborHourly = computed(() => {
    const salary = this.laborSalary();
    return salary != null && salary > 0 ? salary / this.laborMonthlyHours : null;
  });

  // ---- накладные расходы производства ----
  overheads = signal<OverheadSettings>({
    rentMonthly: 0,
    electricityMonthly: 0,
    taxesMonthly: 0,
    salaryOtherMonthly: 0,
    otherMonthly: 0,
  });
  overheadsSaving = signal(false);
  overheadsErr = signal('');
  overheadsMsg = signal('');
  readonly overheadsMonthlyTotal = computed(() => {
    const o = this.overheads();
    return (
      Math.round(
        (o.rentMonthly + o.electricityMonthly + o.taxesMonthly + o.salaryOtherMonthly + o.otherMonthly) * 100
      ) / 100
    );
  });

  docIssueTime = signal('23:59');
  docIssueSaving = signal(false);
  docIssueErr = signal('');
  docIssueMsg = signal('');

  // ---- автообновление Google-таблицы ----
  sheetMinutes = signal<number | null>(null);
  sheetSaving = signal(false);
  sheetPolicyErr = signal('');
  sheetPolicyMsg = signal('');
  /** Даты окна из правила и чем они добавлены: цвет и запрет на отмену в календаре. */
  readonly ruleDays = computed(() => {
    const kinds = new Map<string, RuleKind>();
    const today = this.calendarToday();
    if (!today) return kinds;
    const months = this.calendarMonths();
    for (const match of ruleMatches(months[0].first, months[2].last, this.ruleWeekdays(), this.ruleMonthDays(), today)) {
      kinds.set(match.date, match.kind);
    }
    return kinds;
  });

  /** Все дни доставки для отрисовки: все ручные даты плюс совпадения правила в окне. */
  readonly deliveryDays = computed(() => {
    const days = new Set(this.deliveryDates());
    for (const date of this.ruleDays().keys()) days.add(date);
    return days;
  });

  /** Сколько доставок в показанном окне: ручные даты и правило вместе. */
  readonly deliveriesInWindow = computed(() => {
    const from = this.calendarMonths()[0].first;
    const to = this.calendarMonths()[2].last;
    let total = 0;
    for (const date of this.deliveryDays()) if (date >= from && date <= to) total++;
    return total;
  });

  /** Строки меню магазинов: отмеченные сверху в порядке списка, затем остальные. */
  readonly storePopoverRows = computed<StorePickRow[]>(() => {
    const pop = this.storePopover();
    if (!pop) return [];
    const points = this.storePickerPoints();
    const override = this.calendarStores()[pop.date];
    const byId = new Map(points.map((p) => [p.id, p]));
    const checkedIds = override ?? points.map((p) => p.id);
    const rows: StorePickRow[] = [];
    const seen = new Set<number>();
    for (const id of checkedIds) {
      const point = byId.get(id);
      if (!point) continue;
      rows.push({ id: point.id, code: point.code, name: point.name, checked: true });
      seen.add(id);
    }
    for (const point of points) {
      if (!seen.has(point.id)) rows.push({ id: point.id, code: point.code, name: point.name, checked: false });
    }
    return rows;
  });

  /** На бейдже дня: пусто при ограничении «все», иначе число разрешённых магазинов. */
  dayStoresLabel(date: string): string {
    const override = this.calendarStores()[date];
    return override ? String(override.length) : '';
  }

  dayStoresTitle(date: string): string {
    const override = this.calendarStores()[date];
    if (!override) return 'Магазины доставки: могут все';
    return `Магазины доставки: разрешено ${override.length} из ${this.storePickerPoints().length}`;
  }

  popoverSummary(date: string): string {
    const override = this.calendarStores()[date];
    const total = this.storePickerPoints().length;
    return override
      ? `Разрешено: ${override.length} из ${total}`
      : 'Ограничений нет — могут все магазины';
  }

  openStoresPopover(day: DeliveryDay, event: Event): void {
    event.stopPropagation();
    const rect = (event.currentTarget as HTMLElement).getBoundingClientRect();
    const width = 300;
    const left = Math.max(8, Math.min(rect.left - 40, window.innerWidth - width - 8));
    const top = Math.max(8, Math.min(rect.bottom + 6, window.innerHeight - 460));
    const maxHeight = Math.max(220, window.innerHeight - top - 12);
    this.storePopoverErr.set('');
    this.storePopover.set({ date: day.date, label: day.label, left, top, maxHeight });
    if (!this.storePickerPoints().length) {
      this.api.points$().pipe(takeUntilDestroyed(this.destroyRef)).subscribe({
        next: (points) => this.storePickerPoints.set(points.filter((p) => p.active !== false)),
        error: (e: unknown) => this.storePopoverErr.set(`Не удалось загрузить магазины: ${httpErr(e)}`),
      });
    }
  }

  closeStoresPopover(): void {
    this.storePopover.set(null);
    this.dragStoreId.set(null);
    this.storePopoverErr.set('');
  }

  private saveStoresForPopover(storeIds: number[] | null): void {
    const pop = this.storePopover();
    if (!pop || this.storePopoverSaving()) return;
    this.storePopoverSaving.set(true);
    this.storePopoverErr.set('');
    this.api.saveDeliveryStores$(pop.date, storeIds).pipe(
      takeUntilDestroyed(this.destroyRef),
      finalize(() => this.storePopoverSaving.set(false)),
    ).subscribe({
      next: (saved) => {
        this.calendarStores.update((map) => {
          const next = { ...map };
          if (saved.storeIds === null) delete next[saved.date];
          else next[saved.date] = saved.storeIds;
          return next;
        });
        this.calendarMsg.set(saved.storeIds
          ? `Сохранено: ${pop.label} — магазины доставки ограничены (${saved.storeIds.length}).`
          : `Сохранено: ${pop.label} — магазины доставки без ограничений.`);
      },
      error: (e: unknown) => this.storePopoverErr.set(`Не удалось сохранить список: ${httpErr(e)}`),
    });
  }

  toggleStoreInPopover(row: StorePickRow): void {
    if (this.storePopoverSaving()) return;
    const checked = this.storePopoverRows().filter((r) => r.checked).map((r) => r.id);
    this.saveStoresForPopover(row.checked ? checked.filter((id) => id !== row.id) : [...checked, row.id]);
  }

  resetStoresPopover(): void {
    if (this.storePopoverSaving()) return;
    this.saveStoresForPopover(null);
  }

  onStoreDragStart(row: StorePickRow, event: DragEvent): void {
    if (!row.checked || this.storePopoverSaving()) {
      event.preventDefault();
      return;
    }
    this.dragStoreId.set(row.id);
    event.dataTransfer?.setData('text/plain', String(row.id));
    if (event.dataTransfer) event.dataTransfer.effectAllowed = 'move';
  }

  onStoreDragOver(row: StorePickRow, event: DragEvent): void {
    if (this.dragStoreId() == null || !row.checked) return;
    event.preventDefault();
    if (event.dataTransfer) event.dataTransfer.dropEffect = 'move';
  }

  onStoreDrop(row: StorePickRow, event: DragEvent): void {
    event.preventDefault();
    const from = this.dragStoreId();
    this.dragStoreId.set(null);
    if (from == null || from === row.id || !row.checked || this.storePopoverSaving()) return;
    const ids = this.storePopoverRows().filter((r) => r.checked).map((r) => r.id);
    const next = ids.filter((id) => id !== from);
    const at = next.indexOf(row.id);
    if (at < 0) return;
    next.splice(at, 0, from);
    if (next.join(',') === ids.join(',')) return;
    this.saveStoresForPopover(next);
  }

  onStoreDragEnd(): void {
    this.dragStoreId.set(null);
  }

  ruleKind(date: string): RuleKind | null {
    return this.ruleDays().get(date) ?? null;
  }

  /** Подсказка дня календаря: сколько источников у дня и что сделает клик. */
  ruleHint(date: string): string | null {
    if (date <= this.calendarToday()) return 'Сегодняшнюю и прошедшие даты нельзя изменять';
    const kind = this.ruleKind(date);
    if (!kind) return null;
    return this.deliveryDates().has(date)
      ? `Ручная отметка совпадает с ${this.ruleByPhrase(kind)}: клик снимет только её`
      : `День добавлен по ${this.ruleByPhrase(kind)}: клик поставит ещё и ручную отметку`;
  }

  /** Что за правило держит дату — для подсказки и сообщения об отказе. */
  private ruleSectionLabel(kind: RuleKind): string {
    return kind === 'both' ? '«Каждую неделю» и «Каждый месяц»'
        : kind === 'week' ? '«Каждую неделю»' : '«Каждый месяц»';
  }

  private ruleByPhrase(kind: RuleKind): string {
    return kind === 'both' ? 'правилам «Каждую неделю» и «Каждый месяц»'
        : `правилу ${this.ruleSectionLabel(kind)}`;
  }

  readonly ruleActive = computed(() => this.ruleWeekdays().length > 0 || this.ruleMonthDays().length > 0);

  readonly ruleSummaryLabel = computed(() => {
    const parts: string[] = [];
    if (this.ruleWeekdays().length) parts.push(`${this.ruleWeekdays().length} дн. недели`);
    if (this.ruleMonthDays().length) parts.push(`${this.ruleMonthDays().length} чисел месяца`);
    return parts.length ? parts.join(' + ') : 'выключено';
  });

  /** Первые несколько будущих дат правила — чтобы выбор был виден до похода в календарь. */
  readonly ruleUpcoming = computed(() => {
    const today = this.calendarToday();
    return ruleMatches(
      shiftCalendarDate(today, 1), shiftCalendarDate(today, 60),
      this.ruleWeekdays(), this.ruleMonthDays(), today,
    ).slice(0, 8).map((match) => ({
      ...match,
      label: this.shortDayFormat.format(new Date(`${match.date}T00:00:00Z`)),
    }));
  });

  /** Ближайшая дата правила от сегодняшнего дня: календарное окно на неё не влияет. */
  readonly nextRuleDate = computed(() => {
    const today = this.calendarToday();
    for (let shift = 0; shift <= 366; shift++) {
      const date = shiftCalendarDate(today, shift);
      if (ruleDayKind(date, this.ruleWeekdays(), this.ruleMonthDays())) return date;
    }
    return null;
  });

  /** Ближайшая доставка от сегодня: ручные даты и правило вместе, без привязки к окну. */
  readonly nextDelivery = computed(() => {
    const today = this.calendarToday();
    const manual = [...this.deliveryDates()].filter((date) => date >= today).sort()[0] ?? null;
    const rule = this.nextRuleDate();
    if (!manual) return rule;
    if (!rule) return manual;
    return manual < rule ? manual : rule;
  });

  readonly nextDeliveryLabel = computed(() => {
    const next = this.nextDelivery();
    if (!next) return '—';
    return next === this.calendarToday()
        ? 'сегодня'
        : this.shortDayFormat.format(new Date(`${next}T00:00:00Z`));
  });

  st = signal<AppSettings | null>(null);
  pwdOpen = signal(false);
  err = signal('');
  msg = signal('');
  busy = signal(false);
  testing = signal(false);
  test = signal<GptTestResult | null>(null);
  viaProxy = false;
  proxyUrl = '';

  // ---- валюта ----
  /** Черновик значка: сохраняется кнопкой, пресеты подставляются кликом. */
  readonly currencyDraft = signal('дин.');
  readonly currencySaving = signal(false);
  readonly currencyErr = signal('');
  readonly currencyMsg = signal('');
  readonly currencyPresets = CURRENCY_PRESETS;
  /** Пример суммы в шаблоне: тот же формат, что в таблицах. */
  readonly trim = trim;

  // ---- реквизиты производства ----
  /** Черновик: заполняется со сервера при открытии вкладки, правится и сохраняется кнопкой. */
  readonly prod = signal<ProductionSettings | null>(null);
  readonly prodSaving = signal(false);
  readonly prodLoading = signal(false);
  readonly prodErr = signal('');
  readonly prodMsg = signal('');
  readonly prodFields = PRODUCTION_FIELDS;
  /** Счета отдельным черновиком: в форме это многострочное поле, в модели — массив. */
  readonly prodAccounts = signal('');
  /** Форма читает только черновик: до загрузки в полях пусто, а не undefined. */
  readonly prodDraft = computed<ProductionSettings>(() => this.prod() ?? {
    name: '', legalName: '', address: '', siteAddress: '', pib: '', mb: '',
    gln: '', phone: '', email: '', accounts: [], note: '',
  });

  // ---- сроки годности готовой продукции (Stage 3) ----
  readonly expirySettings = signal<FinishedExpirySettings | null>(null);
  readonly expiryWarningDays = signal<number | null>(3);
  readonly expiryMinShelfDaysOnShip = signal<number | null>(0);
  readonly expiryInclusive = signal(false);
  readonly expiryLoading = signal(false);
  readonly expirySaving = signal(false);
  readonly expiryErr = signal('');
  readonly expiryMsg = signal('');
  readonly expiryValid = computed(() => {
    const warningDays = this.expiryWarningDays();
    const minShelfDaysOnShip = this.expiryMinShelfDaysOnShip();
    return warningDays != null && Number.isInteger(warningDays) && warningDays >= 0 && warningDays <= 30 &&
      minShelfDaysOnShip != null && Number.isInteger(minShelfDaysOnShip) &&
      minShelfDaysOnShip >= 0 && minShelfDaysOnShip <= 365;
  });

  // ---- категории номенклатуры ----
  cats = signal<RawCategory[]>([]);
  catsErr = signal('');
  catsMsg = signal('');
  newCatName = signal('');
  newCatIcon = signal('');
  newCatColor = signal('#eef2f7');
  editingCat = signal<number | null>(null);
  editCatName = signal('');
  editCatIcon = signal('');
  editCatColor = signal('#eef2f7');

  // ---- каталог продукции ----
  productCatalogs = signal<ProductCatalog[]>([]);
  pcErr = signal('');
  pcMsg = signal('');
  newPcName = signal('');
  newPcIcon = signal('');
  newPcColor = signal('#eef2f7');
  editingPc = signal<number | null>(null);
  editPcName = signal('');
  editPcIcon = signal('');
  editPcColor = signal('#eef2f7');

  // ---- ручная сортировка перетаскиванием ----
  dragCatId = signal<number | null>(null);
  dragCatOver = signal<number | null>(null);
  dragPcId = signal<number | null>(null);
  dragPcOver = signal<number | null>(null);

  /** Набор иконок каталога: одна иконка не может быть у двух каталогов. */
  readonly catalogIcons = [
    '🥗', '🥙', '🌯', '🌮', '🍕', '🍔', '🍟', '🍲', '🍜', '🥘', '🍛', '🍣',
    '🍱', '🥟', '🍤', '🥩', '🍗', '🐟', '🥦', '🥕', '🍅', '🥔', '🍞', '🥐',
    '🍰', '🍦', '🧁', '🍪', '🥤', '☕', '🌶️', '🧂', '🧊', '⭐',
    '🥫', '🥛', '🥚', '🫒', '🍎',
  ];

  /** Имя каталога, уже занявшего иконку ('' — свободна). */
  iconOwner(icon: string, selfId: number | null): string {
    return this.productCatalogs().find((c) => c.icon === icon && c.id !== selfId)?.name ?? '';
  }

  /** Имя категории номенклатуры, уже занявшей иконку ('' — свободна). */
  catIconOwner(icon: string, selfId: number | null): string {
    return this.cats().find((c) => c.icon === icon && c.id !== selfId)?.name ?? '';
  }

  ngOnInit(): void {
    this.loadCalendar();
    this.api.points$().pipe(takeUntilDestroyed(this.destroyRef)).subscribe({
      next: (points) => this.storePickerPoints.set(points.filter((p) => p.active !== false)),
      error: () => undefined,
    });
    this.loadRule();
    this.loadCutoff();
    this.loadLaborPolicy();
    this.loadDocPolicy();
    this.loadSheetPolicy();
    this.load();
    this.loadCats();
    this.loadPcs();
  }

  deliveriesInMonth(month: string): number {
    return [...this.deliveryDays()].filter(date => date.startsWith(month + '-')).length;
  }

  /** Сервер отдаёт всё расписание разом, поэтому перелистывание окна — только сдвиг на клиенте. */
  moveCalendar(months: number): void {
    if (this.calendarLoading() || this.calendarSaving().size || this.ruleSaving()) return;
    this.calendarOffset.update(offset => offset + months);
  }

  loadCalendar(): void {
    if (this.calendarSaving().size) return;
    this.calendarRequest?.unsubscribe();
    this.calendarLoading.set(true);
    this.calendarReady.set(false);
    this.calendarErr.set('');
    this.calendarMsg.set('');
    this.deliveryDates.set(new Set());
    this.calendarRequest = this.api.deliveryCalendar$().pipe(
        takeUntilDestroyed(this.destroyRef),
        finalize(() => this.calendarLoading.set(false)),
    ).subscribe({
      next: ({ today, dates, stores }) => {
        this.calendarToday.set(today);
        this.deliveryDates.set(new Set(dates));
        this.calendarStores.set(stores ?? {});
        this.calendarReady.set(true);
      },
      error: (e: unknown) => this.calendarErr.set(`Не удалось загрузить расписание: ${httpErr(e)}`),
    });
  }

  toggleDelivery(day: DeliveryDay): void {
    if (!this.calendarReady() || this.ruleSaving() || day.date <= this.calendarToday() || this.calendarSaving().has(day.date)) return;
    const covered = this.ruleKind(day.date);
    const enabled = !this.deliveryDates().has(day.date);
    this.calendarSaving.update((dates) => new Set(dates).add(day.date));
    this.calendarErr.set('');
    this.calendarMsg.set('');
    this.api.setDeliveryDate$(day.date, enabled).pipe(
        takeUntilDestroyed(this.destroyRef),
        finalize(() => this.calendarSaving.update((dates) => {
          const next = new Set(dates);
          next.delete(day.date);
          return next;
        })),
    ).subscribe({
      next: (saved) => {
        this.deliveryDates.update((dates) => {
          const next = new Set(dates);
          if (saved.enabled) next.add(saved.date);
          else next.delete(saved.date);
          return next;
        });
        this.calendarMsg.set(saved.enabled
            ? `Сохранено: ${day.label} — ручная отметка${covered ? `, день уже идёт по ${this.ruleByPhrase(covered)}` : ''}.`
            : covered
              ? `Сохранено: ${day.label} — ручная отметка снята, доставка осталась по ${this.ruleByPhrase(covered)}.`
              : `Сохранено: ${day.label} — без доставки.`);
      },
      error: (e: unknown) => this.calendarErr.set(`Не удалось сохранить дату. Нажмите на неё ещё раз: ${httpErr(e)}`),
    });
  }

  goDeliveryTab(tab: 'calendar' | 'week' | 'month'): void {
    this.deliveryTab.set(tab);
    this.ruleErr.set('');
    this.ruleMsg.set('');
  }

  loadRule(): void {
    this.api.deliveryRule$().pipe(takeUntilDestroyed(this.destroyRef)).subscribe({
      next: (rule) => {
        this.ruleWeekdays.set(rule.weekdays);
        this.ruleMonthDays.set(rule.monthDays);
      },
      error: (e: unknown) => this.ruleErr.set(`Не удалось загрузить правило доставок: ${httpErr(e)}`),
    });
  }

  loadCutoff(): void {
    this.api.deliveryCutoff$().pipe(takeUntilDestroyed(this.destroyRef)).subscribe({
      next: ({ cutoffHours }) => this.cutoffHours.set(cutoffHours),
      error: (e: unknown) => this.cutoffErr.set(`Не удалось загрузить срок приёма заказа: ${httpErr(e)}`),
    });
  }

  saveCutoff(): void {
    const hours = Number(this.cutoffHours());
    if (!Number.isInteger(hours) || hours < 0 || hours > 240) {
      this.cutoffErr.set('Укажите целое число часов от 0 до 240');
      this.cutoffMsg.set('');
      return;
    }
    if (this.cutoffSaving()) return;
    this.cutoffSaving.set(true);
    this.cutoffErr.set('');
    this.cutoffMsg.set('');
    this.api.saveDeliveryCutoff$({ cutoffHours: hours }).pipe(
        takeUntilDestroyed(this.destroyRef),
        finalize(() => this.cutoffSaving.set(false)),
    ).subscribe({
      next: ({ cutoffHours }) => {
        this.cutoffHours.set(cutoffHours);
        this.cutoffMsg.set(`Сохранено: заказ закрывается за ${cutoffHours} ч до конца дня доставки.`);
      },
      error: (e: unknown) => this.cutoffErr.set(`Не удалось сохранить срок: ${httpErr(e)}`),
    });
  }

  loadLaborPolicy(): void {
    this.api.laborSettings$().pipe(takeUntilDestroyed(this.destroyRef)).subscribe({
      next: (s) => this.laborSalary.set(s.monthlySalary > 0 ? s.monthlySalary : null),
      error: (e: unknown) => this.laborErr.set(`Не удалось загрузить зарплату: ${httpErr(e)}`),
    });
  }

  setLaborSalary(value: unknown): void {
    if (value === '' || value == null) {
      this.laborSalary.set(null);
      return;
    }
    const n = Number(value);
    this.laborSalary.set(Number.isFinite(n) && n >= 0 ? n : null);
  }

  saveLabor(): void {
    const salary = this.laborSalary();
    if (salary == null || !(salary >= 0)) {
      this.laborErr.set('Укажите среднюю зарплату числом');
      this.laborMsg.set('');
      return;
    }
    this.laborSaving.set(true);
    this.laborErr.set('');
    this.laborMsg.set('');
    this.api.saveLaborSettings$({ monthlySalary: salary }).pipe(takeUntilDestroyed(this.destroyRef)).subscribe({
      next: (s) => {
        this.laborSaving.set(false);
        this.laborSalary.set(s.monthlySalary);
        this.laborMsg.set('Сохранено: графики труда пересчитаются с новой зарплатой');
      },
      error: (e: unknown) => {
        this.laborSaving.set(false);
        this.laborErr.set(`Не удалось сохранить: ${httpErr(e)}`);
      },
    });
  }

  loadOverheads(): void {
    this.overheadsErr.set('');
    this.api.overheadSettings$().pipe(takeUntilDestroyed(this.destroyRef)).subscribe({
      next: (s) => this.overheads.set(s),
      error: (e: unknown) => this.overheadsErr.set(`Не удалось загрузить расходы: ${httpErr(e)}`),
    });
  }

  setOverhead(field: keyof OverheadSettings, value: unknown): void {
    const n = value === '' || value == null ? 0 : Number(value);
    if (!Number.isFinite(n) || n < 0) return;
    this.overheads.update((o) => ({ ...o, [field]: n }));
  }

  saveOverheads(): void {
    this.overheadsSaving.set(true);
    this.overheadsErr.set('');
    this.overheadsMsg.set('');
    this.api.saveOverheadSettings$(this.overheads()).pipe(takeUntilDestroyed(this.destroyRef)).subscribe({
      next: (s) => {
        this.overheadsSaving.set(false);
        this.overheads.set(s);
        this.overheadsMsg.set('Сохранено: вкладка «Экономика» пересчитается');
      },
      error: (e: unknown) => {
        this.overheadsSaving.set(false);
        this.overheadsErr.set(`Не удалось сохранить: ${httpErr(e)}`);
      },
    });
  }

  loadDocPolicy(): void {    this.api.documentsSettings$().pipe(takeUntilDestroyed(this.destroyRef)).subscribe({
      next: (s) => this.docIssueTime.set(s.issueTime),
      error: (e: unknown) => this.docIssueErr.set(`Не удалось загрузить время фиксации: ${httpErr(e)}`),
    });
  }

  saveDocIssue(): void {
    if (!/^([01]\d|2[0-3]):[0-5]\d$/.test(this.docIssueTime())) {
      this.docIssueErr.set('Время — в формате ЧЧ:ММ (00:00–23:59)');
      this.docIssueMsg.set('');
      return;
    }
    if (this.docIssueSaving()) return;
    this.docIssueSaving.set(true);
    this.docIssueErr.set('');
    this.docIssueMsg.set('');
    this.api.saveDocumentsSettings$({ issueTime: this.docIssueTime() }).pipe(
      takeUntilDestroyed(this.destroyRef),
      finalize(() => this.docIssueSaving.set(false)),
    ).subscribe({
      next: (s) => {
        this.docIssueTime.set(s.issueTime);
        this.docIssueMsg.set(`Сохранено: документы фиксируются в ${s.issueTime} дня доставки.`);
      },
      error: (e: unknown) => this.docIssueErr.set(`Не удалось сохранить время: ${httpErr(e)}`),
    });
  }

  loadSheetPolicy(): void {
    this.api.sheetSettings$().pipe(takeUntilDestroyed(this.destroyRef)).subscribe({
      next: (s) => this.sheetMinutes.set(s.syncMinutes),
      error: (e: unknown) => this.sheetPolicyErr.set(`Не удалось загрузить интервал: ${httpErr(e)}`),
    });
  }

  saveSheetMinutes(): void {
    const minutes = Number(this.sheetMinutes());
    if (!Number.isInteger(minutes) || minutes < 0 || minutes > 1440) {
      this.sheetPolicyErr.set('Интервал — целое число минут от 0 до 1440');
      this.sheetPolicyMsg.set('');
      return;
    }
    if (this.sheetSaving()) return;
    this.sheetSaving.set(true);
    this.sheetPolicyErr.set('');
    this.sheetPolicyMsg.set('');
    this.api.saveSheetSettings$({ syncMinutes: minutes }).pipe(
      takeUntilDestroyed(this.destroyRef),
      finalize(() => this.sheetSaving.set(false)),
    ).subscribe({
      next: (s) => {
        this.sheetMinutes.set(s.syncMinutes);
        this.sheetPolicyMsg.set(s.syncMinutes
          ? `Сохранено: таблица обновляется каждые ${s.syncMinutes} мин.`
          : 'Сохранено: таблица обновляется только по кнопке.');
      },
      error: (e: unknown) => this.sheetPolicyErr.set(`Не удалось сохранить интервал: ${httpErr(e)}`),
    });
  }

  toggleRuleDay(kind: 'week' | 'month', value: number): void {
    if (this.ruleSaving()) return;
    const current = kind === 'week' ? this.ruleWeekdays() : this.ruleMonthDays();
    const next = current.includes(value)
        ? current.filter((day) => day !== value)
        : [...current, value].sort((a, b) => a - b);
    this.saveRule(kind === 'week'
        ? { weekdays: next, monthDays: this.ruleMonthDays() }
        : { weekdays: this.ruleWeekdays(), monthDays: next });
  }

  clearCurrentRule(): void {
    if (this.ruleSaving()) return;
    this.saveRule(this.deliveryTab() === 'week'
        ? { weekdays: [], monthDays: this.ruleMonthDays() }
        : { weekdays: this.ruleWeekdays(), monthDays: [] });
  }

  /** Чипы загораются сразу; при сбое откатываемся к правилу, которое лежит в БД. */
  private saveRule(next: DeliveryRule): void {
    const previous: DeliveryRule = { weekdays: this.ruleWeekdays(), monthDays: this.ruleMonthDays() };
    this.ruleWeekdays.set(next.weekdays);
    this.ruleMonthDays.set(next.monthDays);
    this.ruleSaving.set(true);
    this.ruleErr.set('');
    this.ruleMsg.set('');
    this.api.saveDeliveryRule$(next).pipe(
        takeUntilDestroyed(this.destroyRef),
        finalize(() => this.ruleSaving.set(false)),
    ).subscribe({
      next: () => {
        this.ruleMsg.set(this.ruleActive()
            ? `Сохранено: ${this.ruleSummaryLabel()} — такие дни календарь отмечает сразу.`
            : 'Правило выключено: даты добавляются только вручную.');
      },
      error: (e: unknown) => {
        this.ruleWeekdays.set(previous.weekdays);
        this.ruleMonthDays.set(previous.monthDays);
        this.ruleErr.set(`Не удалось сохранить правило: ${httpErr(e)}`);
      },
    });
  }

  load(quiet = false): void {
    if (!quiet) { this.err.set(''); this.msg.set(''); }
    this.api.settings$().subscribe({
      next: (s) => {
        this.st.set(s);
        this.viaProxy = s.gpt.viaProxy;
        this.proxyUrl = s.gpt.proxyUrl;
        this.test.set(null);
        if (s.currency?.symbol) {
          this.currencyDraft.set(s.currency.symbol);
          setCurrencySymbol(s.currency.symbol);
        }
      },
      error: (e: unknown) => this.err.set(httpErr(e)),
    });
  }

  /** Значок валюты: сохраняется в настройках и сразу применяется ко всем суммам. */
  saveCurrency(): void {
    const symbol = this.currencyDraft().replace(/\s+/g, ' ').trim();
    if (!symbol || this.currencySaving()) return;
    this.currencySaving.set(true);
    this.currencyErr.set('');
    this.currencyMsg.set('');
    this.api.saveCurrency$(symbol).subscribe({
      next: (r) => {
        this.currencySaving.set(false);
        this.currencyDraft.set(r.symbol);
        setCurrencySymbol(r.symbol);
        this.currencyMsg.set(`Сохранено: суммы теперь с «${r.symbol}»`);
      },
      error: (e: unknown) => { this.currencySaving.set(false); this.currencyErr.set(httpErr(e)); },
    });
  }

  /**
   * Реквизиты производства: черновик подтягивается один раз при открытии вкладки,
   * «Сбросить правки» перечитывает сохранённую версию.
   */
  loadProduction(force = false): void {
    if (this.prodLoading() || (this.prod() && !force)) return;
    this.prodLoading.set(true);
    this.prodErr.set('');
    this.prodMsg.set('');
    this.api.productionSettings$().subscribe({
      next: (p) => {
        this.prod.set(p);
        this.prodAccounts.set(p.accounts.join('\n'));
        this.prodLoading.set(false);
      },
      error: (e: unknown) => { this.prodLoading.set(false); this.prodErr.set(httpErr(e)); },
    });
  }

  patchProduction(key: ProductionFieldKey | 'note', value: string): void {
    const cur = this.prod();
    if (cur) this.prod.set({ ...cur, [key]: value });
  }

  saveProduction(): void {
    const cur = this.prod();
    if (!cur || this.prodSaving()) return;
    const accounts = this.prodAccounts().split('\n').map((a) => a.trim()).filter(Boolean);
    this.prodSaving.set(true);
    this.prodMsg.set('');
    this.api.saveProductionSettings$({ ...cur, accounts }).subscribe({
      next: (p) => {
        this.prodSaving.set(false);
        this.prod.set(p);
        this.prodAccounts.set(p.accounts.join('\n'));
        this.prodMsg.set('Реквизиты сохранены — обновите открытую отгрузку, если она уже на экране.');
      },
      error: (e: unknown) => { this.prodSaving.set(false); this.prodErr.set(httpErr(e)); },
    });
  }

  /** Сроки годности: черновик перечитывается при каждом открытии вкладки. */
  loadFinishedExpiry(): void {
    if (this.expiryLoading()) return;
    this.expiryLoading.set(true);
    this.expiryErr.set('');
    this.expiryMsg.set('');
    this.api.finishedExpirySettings$().pipe(
      takeUntilDestroyed(this.destroyRef),
      finalize(() => this.expiryLoading.set(false)),
    ).subscribe({
      next: (s) => this.applyFinishedExpiry(s),
      error: (e: unknown) => this.expiryErr.set(`Не удалось загрузить сроки годности: ${httpErr(e)}`),
    });
  }

  private applyFinishedExpiry(s: FinishedExpirySettings): void {
    this.expirySettings.set(s);
    this.expiryWarningDays.set(s.warningDays);
    this.expiryMinShelfDaysOnShip.set(s.minShelfDaysOnShip);
    this.expiryInclusive.set(s.expiryDateInclusive);
  }

  setExpiryDays(field: 'warningDays' | 'minShelfDaysOnShip', value: unknown): void {
    const raw = value === '' || value == null ? null : Number(value);
    const next = raw != null && Number.isFinite(raw) ? raw : null;
    if (field === 'warningDays') this.expiryWarningDays.set(next);
    else this.expiryMinShelfDaysOnShip.set(next);
  }

  saveFinishedExpiry(): void {
    if (this.expirySaving() || this.expiryLoading()) return;
    this.expiryErr.set('');
    this.expiryMsg.set('');
    const warningDays = this.expiryWarningDays();
    const minShelfDaysOnShip = this.expiryMinShelfDaysOnShip();
    if (warningDays == null || !Number.isInteger(warningDays) || warningDays < 0 || warningDays > 30) {
      this.expiryErr.set('Окно предупреждения — целое число дней от 0 до 30');
      return;
    }
    if (minShelfDaysOnShip == null || !Number.isInteger(minShelfDaysOnShip) ||
        minShelfDaysOnShip < 0 || minShelfDaysOnShip > 365) {
      this.expiryErr.set('Минимальный срок при отгрузке — целое число дней от 0 до 365');
      return;
    }
    this.expirySaving.set(true);
    this.api.saveFinishedExpirySettings$({
      warningDays,
      minShelfDaysOnShip,
      expiryDateInclusive: this.expiryInclusive(),
    }).pipe(
      takeUntilDestroyed(this.destroyRef),
      finalize(() => this.expirySaving.set(false)),
    ).subscribe({
      next: (s) => {
        this.applyFinishedExpiry(s);
        this.expiryMsg.set('Сроки годности сохранены');
      },
      error: (e: unknown) => this.expiryErr.set(`Не удалось сохранить сроки годности: ${httpErr(e)}`),
    });
  }

  save(): void {
    this.busy.set(true);
    this.err.set('');
    this.msg.set('');
    this.api.saveGptSettings$({ viaProxy: this.viaProxy, proxyUrl: this.proxyUrl.trim() }).subscribe({
      next: (r) => {
        this.busy.set(false);
        this.viaProxy = r.gpt.viaProxy;
        this.proxyUrl = r.gpt.proxyUrl;
        this.msg.set(r.gpt.viaProxy ? `Сохранено: GPT через ${r.gpt.proxyUrl}` : 'Сохранено: GPT напрямую');
        this.load(true);
      },
      error: (e: unknown) => { this.busy.set(false); this.err.set(httpErr(e)); },
    });
  }

  runTest(): void {
    this.testing.set(true);
    this.err.set('');
    this.api.testGpt$().subscribe({
      next: (r) => { this.testing.set(false); this.test.set(r); },
      error: (e: unknown) => { this.testing.set(false); this.err.set(httpErr(e)); },
    });
  }

  // ---- категории номенклатуры ----
  loadCats(): void {
    this.api.rawCategories$().subscribe({
      next: (c) => this.cats.set(c),
      error: (e: unknown) => this.catsErr.set(httpErr(e)),
    });
  }

  createCat(): void {
    const name = this.newCatName().trim();
    if (!name) return;
    this.catsErr.set('');
    this.catsMsg.set('');
    this.api.createRawCategory$(name, this.newCatIcon(), this.newCatColor()).subscribe({
      next: () => {
        this.newCatName.set('');
        this.newCatIcon.set('');
        this.newCatColor.set('#eef2f7');
        this.catsMsg.set(`Категория «${name.toLowerCase()}» добавлена ✓`);
        this.loadCats();
      },
      error: (e: unknown) => this.catsErr.set(httpErr(e)),
    });
  }

  startRename(c: RawCategory): void {
    this.editingCat.set(c.id);
    this.editCatName.set(c.name);
    this.editCatIcon.set(c.icon ?? '');
    this.editCatColor.set(c.color || '#eef2f7');
  }

  saveRename(): void {
    const id = this.editingCat();
    const name = this.editCatName().trim();
    if (!id || !name) { this.editingCat.set(null); return; }
    this.catsErr.set('');
    this.catsMsg.set('');
    this.api.updateRawCategory$(id, { name, icon: this.editCatIcon(), color: this.editCatColor() }).subscribe({
      next: () => {
        this.editingCat.set(null);
        this.catsMsg.set('Категория изменена ✓');
        this.loadCats();
      },
      error: (e: unknown) => this.catsErr.set(httpErr(e)),
    });
  }

  deleteCat(c: RawCategory): void {
    if (!confirm(`Удалить категорию «${c.name}»? Её позиции перейдут в «прочее».`)) return;
    this.catsErr.set('');
    this.catsMsg.set('');
    this.api.deleteRawCategory$(c.id).subscribe({
      next: () => {
        this.catsMsg.set(`Категория «${c.name}» удалена`);
        this.loadCats();
      },
      error: (e: unknown) => this.catsErr.set(httpErr(e)),
    });
  }

  /** Перестановка элемента списка: dragged встаёт на место target. */
  private moveTo<T extends { id: number }>(list: T[], fromId: number, toId: number): T[] {
    const from = list.findIndex((x) => x.id === fromId);
    const to = list.findIndex((x) => x.id === toId);
    if (from < 0 || to < 0 || from === to) return list;
    const next = [...list];
    const [item] = next.splice(from, 1);
    next.splice(to, 0, item);
    return next;
  }

  onCatDragStart(e: DragEvent, c: RawCategory): void {
    if (this.editingCat() === c.id) { e.preventDefault(); return; }
    this.dragCatId.set(c.id);
    this.dragCatOver.set(null);
    if (e.dataTransfer) {
      e.dataTransfer.effectAllowed = 'move';
      e.dataTransfer.setData('text/plain', String(c.id));
    }
  }

  onCatDragOver(e: DragEvent, c: RawCategory): void {
    if (this.dragCatId() === null) return;
    e.preventDefault();
    if (e.dataTransfer) e.dataTransfer.dropEffect = 'move';
    if (this.dragCatOver() !== c.id) this.dragCatOver.set(c.id);
  }

  onCatDrop(e: DragEvent, c: RawCategory): void {
    e.preventDefault();
    const from = this.dragCatId();
    this.dragCatEnd();
    if (from === null || from === c.id) return;
    const next = this.moveTo(this.cats(), from, c.id);
    if (next === this.cats()) return;
    this.cats.set(next);
    this.saveCatOrder();
  }

  onCatDragEnd(): void { this.dragCatEnd(); }

  private dragCatEnd(): void {
    this.dragCatId.set(null);
    this.dragCatOver.set(null);
  }

  private saveCatOrder(): void {
    this.catsErr.set('');
    this.catsMsg.set('');
    this.api.reorderRawCategories$(this.cats().map((c) => c.id)).subscribe({
      next: () => this.catsMsg.set('Порядок сохранён ✓'),
      error: (e: unknown) => {
        this.catsErr.set(`Не удалось сохранить порядок: ${httpErr(e)}`);
        this.loadCats();
      },
    });
  }

  // ---- каталог продукции ----
  loadPcs(): void {
    this.api.productCatalogList$().subscribe({
      next: (c) => this.productCatalogs.set(c),
      error: (e: unknown) => this.pcErr.set(httpErr(e)),
    });
  }

  createPc(): void {
    const name = this.newPcName().trim();
    if (!name) return;
    this.pcErr.set('');
    this.pcMsg.set('');
    this.api.createProductCatalog$(name, this.newPcIcon().trim(), this.newPcColor()).subscribe({
      next: () => {
        this.newPcName.set('');
        this.newPcIcon.set('');
        this.pcMsg.set(`Каталог «${name.toLowerCase()}» добавлен ✓`);
        this.loadPcs();
      },
      error: (e: unknown) => this.pcErr.set(httpErr(e)),
    });
  }

  startPcRename(c: ProductCatalog): void {
    this.editingPc.set(c.id);
    this.editPcName.set(c.name);
    this.editPcIcon.set(c.icon ?? '');
    this.editPcColor.set(c.color || '#eef2f7');
  }

  savePcRename(): void {
    const id = this.editingPc();
    const name = this.editPcName().trim();
    if (!id || !name) { this.editingPc.set(null); return; }
    this.pcErr.set('');
    this.pcMsg.set('');
    this.api.updateProductCatalog$(id, {
      name,
      icon: this.editPcIcon().trim(),
      color: this.editPcColor(),
    }).subscribe({
      next: () => {
        this.editingPc.set(null);
        this.pcMsg.set('Каталог переименован ✓');
        this.loadPcs();
      },
      error: (e: unknown) => this.pcErr.set(httpErr(e)),
    });
  }

  deletePc(c: ProductCatalog): void {
    if (!confirm(`Удалить каталог «${c.name}»? Техкарты останутся, но без каталога.`)) return;
    this.pcErr.set('');
    this.pcMsg.set('');
    this.api.deleteProductCatalog$(c.id).subscribe({
      next: () => {
        this.pcMsg.set(`Каталог «${c.name}» удалён`);
        this.loadPcs();
      },
      error: (e: unknown) => this.pcErr.set(httpErr(e)),
    });
  }

  onPcDragStart(e: DragEvent, c: ProductCatalog): void {
    if (this.editingPc() === c.id) { e.preventDefault(); return; }
    this.dragPcId.set(c.id);
    this.dragPcOver.set(null);
    if (e.dataTransfer) {
      e.dataTransfer.effectAllowed = 'move';
      e.dataTransfer.setData('text/plain', String(c.id));
    }
  }

  onPcDragOver(e: DragEvent, c: ProductCatalog): void {
    if (this.dragPcId() === null) return;
    e.preventDefault();
    if (e.dataTransfer) e.dataTransfer.dropEffect = 'move';
    if (this.dragPcOver() !== c.id) this.dragPcOver.set(c.id);
  }

  onPcDrop(e: DragEvent, c: ProductCatalog): void {
    e.preventDefault();
    const from = this.dragPcId();
    this.dragPcEnd();
    if (from === null || from === c.id) return;
    const next = this.moveTo(this.productCatalogs(), from, c.id);
    if (next === this.productCatalogs()) return;
    this.productCatalogs.set(next);
    this.savePcOrder();
  }

  onPcDragEnd(): void { this.dragPcEnd(); }

  private dragPcEnd(): void {
    this.dragPcId.set(null);
    this.dragPcOver.set(null);
  }

  private savePcOrder(): void {
    this.pcErr.set('');
    this.pcMsg.set('');
    this.api.reorderProductCatalogs$(this.productCatalogs().map((c) => c.id)).subscribe({
      next: () => this.pcMsg.set('Порядок сохранён ✓'),
      error: (e: unknown) => {
        this.pcErr.set(`Не удалось сохранить порядок: ${httpErr(e)}`);
        this.loadPcs();
      },
    });
  }
}
