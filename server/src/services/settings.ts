/**
 * Настройки, которые админ меняет прямо в CRM, а не правкой server/.env.
 *
 * Сейчас это транспорт запросов к OpenAI: из ряда стран api.openai.com отвечает
 * 403 unsupported_country_region_territory, поэтому запросы можно завернуть
 * в SOCKS5-прокси (Tor на 127.0.0.1:9050) или в обычный HTTP-прокси.
 *
 * Значения лежат в app_settings (key -> jsonb) и кешируются в памяти на несколько
 * секунд: переключатель в интерфейсе действует сразу, без перезапуска сервиса.
 */
import * as net from 'net';
import { config } from '../config';
import { pool } from '../db';
import { ApiError } from '../http';
import type { Actor } from './audit';

export const GPT_KEY = 'gpt';

// ---------- валюта ----------

export const CURRENCY_KEY = 'currency';

export interface CurrencySettings {
  /** Значок валюты в интерфейсе: «дин.», RSD, €. Печатается после суммы: «1 250,00 дин.». */
  symbol: string;
}

/** Динар — валюта документов и каталога; ₽ в этом бизнесе не используется. */
export const CURRENCY_DEFAULTS: CurrencySettings = { symbol: 'дин.' };

/** Значок не должен ломать вёрстку: 1–6 знаков, без переводов строк и пустоты. */
export function normalizeCurrencySymbol(raw: unknown): string {
  const s = String(raw ?? '').replace(/\s+/g, ' ').trim();
  if (!s) return CURRENCY_DEFAULTS.symbol;
  if (s.length > 6) throw new ApiError(400, 'Значок валюты — не больше 6 символов');
  return s;
}

export async function currencySettings(): Promise<CurrencySettings> {
  const { rows } = await pool.query('select value from app_settings where key = $1', [CURRENCY_KEY]);
  const raw = (rows[0]?.value ?? {}) as Partial<CurrencySettings>;
  const symbol = typeof raw.symbol === 'string' ? raw.symbol.trim() : '';
  return { symbol: symbol ? symbol.slice(0, 6) : CURRENCY_DEFAULTS.symbol };
}

export async function saveCurrencySettings(next: CurrencySettings, actor: Actor): Promise<CurrencySettings> {
  await pool.query(
    `insert into app_settings (key, value, updated_at, updated_by)
     values ($1, $2::jsonb, now(), $3)
     on conflict (key) do update
        set value = excluded.value, updated_at = now(), updated_by = excluded.updated_by`,
    [CURRENCY_KEY, JSON.stringify(next), actor?.login ?? 'system']
  );
  return next;
}

// ---------- приём заказов магазина ----------

export const DELIVERY_KEY = 'delivery';

export interface DeliverySettings {
  /**
   * За сколько часов до конца дня доставки закрывается приём заказа.
   * День доставки длится до 24:00, поэтому 36 ч — это 12:00 предыдущего дня.
   */
  cutoffHours: number;
}

export const DELIVERY_DEFAULTS: DeliverySettings = { cutoffHours: 36 };
export const CUTOFF_MAX_HOURS = 240;

export async function deliverySettings(): Promise<DeliverySettings> {
  const { rows } = await pool.query('select value from app_settings where key = $1', [DELIVERY_KEY]);
  const raw = (rows[0]?.value ?? {}) as Partial<DeliverySettings>;
  const hours = Number(raw.cutoffHours);
  return {
    cutoffHours:
      Number.isFinite(hours) && hours >= 0 && hours <= CUTOFF_MAX_HOURS
        ? Math.round(hours)
        : DELIVERY_DEFAULTS.cutoffHours,
  };
}

export async function saveDeliverySettings(next: DeliverySettings, actor: Actor): Promise<DeliverySettings> {
  await pool.query(
    `insert into app_settings (key, value, updated_at, updated_by)
     values ($1, $2::jsonb, now(), $3)
     on conflict (key) do update
        set value = excluded.value, updated_at = now(), updated_by = excluded.updated_by`,
    [DELIVERY_KEY, JSON.stringify(next), actor?.login ?? 'system']
  );
  return next;
}

export interface GptSettings {
  /** Все запросы к OpenAI идут через прокси (по умолчанию — Tor). */
  viaProxy: boolean;
  /** socks5h://127.0.0.1:9050 — Tor; http://host:port — обычный прокси. */
  proxyUrl: string;
}

export const GPT_DEFAULTS: GptSettings = {
  viaProxy: false,
  proxyUrl: 'socks5h://127.0.0.1:9050',
};

/** Схемы, которые понимают socks-proxy-agent / https-proxy-agent. */
const PROXY_SCHEMES = ['socks5h:', 'socks5:', 'socks4a:', 'socks4:', 'http:', 'https:'];

/** Приводит адрес прокси к виду scheme://host:port; «127.0.0.1:9050» считаем SOCKS5. */
export function normalizeProxyUrl(raw: unknown): string {
  const s = String(raw ?? '').trim();
  if (!s) return GPT_DEFAULTS.proxyUrl;
  const withScheme = /^[a-z][a-z0-9+.-]*:\/\//i.test(s) ? s : `socks5h://${s}`;
  let u: URL;
  try {
    u = new URL(withScheme);
  } catch {
    throw new ApiError(400, `Не разобрал адрес прокси «${s}». Пример: socks5h://127.0.0.1:9050`);
  }
  if (!PROXY_SCHEMES.includes(u.protocol)) {
    throw new ApiError(400, `Поддерживаются socks5h://, socks5://, socks4://, http:// и https://, а не «${u.protocol}//»`);
  }
  if (!u.hostname) throw new ApiError(400, 'В адресе прокси нет хоста');
  const port = u.port || (/^https?:$/.test(u.protocol) ? '8080' : '9050');
  return `${u.protocol}//${u.hostname}:${port}`;
}

/** Хост и порт прокси — для индикатора доступности на странице настроек. */
export function proxyTarget(proxyUrl: string): { scheme: string; host: string; port: number } {
  const u = new URL(proxyUrl);
  return {
    scheme: u.protocol.replace(':', ''),
    host: u.hostname,
    port: Number(u.port || (/^https?:$/.test(u.protocol) ? 8080 : 9050)),
  };
}

/** Проверка «порт прокси вообще слушается» — быстрая, для статуса в интерфейсе. */
export function tcpProbe(host: string, port: number, timeoutMs = 1500): Promise<boolean> {
  return new Promise((resolve) => {
    const sock = net.connect({ host, port });
    const done = (ok: boolean): void => {
      sock.destroy();
      resolve(ok);
    };
    sock.setTimeout(timeoutMs, () => done(false));
    sock.once('connect', () => done(true));
    sock.once('error', () => done(false));
  });
}

// Настройки читаются на каждый запрос к GPT, поэтому держим их в памяти
// недолго: правка в интерфейсе подхватывается сразу, а чужие изменения — за 5 с.
let cache: { value: GptSettings; at: number } | null = null;
const CACHE_MS = 5000;

export async function gptSettings(): Promise<GptSettings> {
  if (cache && Date.now() - cache.at < CACHE_MS) return cache.value;
  const { rows } = await pool.query('select value from app_settings where key = $1', [GPT_KEY]);
  const raw = (rows[0]?.value ?? {}) as Partial<GptSettings>;
  const value: GptSettings = {
    viaProxy: Boolean(raw.viaProxy),
    proxyUrl: typeof raw.proxyUrl === 'string' && raw.proxyUrl ? raw.proxyUrl : GPT_DEFAULTS.proxyUrl,
  };
  cache = { value, at: Date.now() };
  return value;
}

export async function saveGptSettings(next: GptSettings, actor: Actor): Promise<GptSettings> {
  await pool.query(
    `insert into app_settings (key, value, updated_at, updated_by)
     values ($1, $2::jsonb, now(), $3)
     on conflict (key) do update
        set value = excluded.value, updated_at = now(), updated_by = excluded.updated_by`,
    [GPT_KEY, JSON.stringify(next), actor?.login ?? 'system']
  );
  cache = { value: next, at: Date.now() };
  return next;
}

// ---------- реквизиты производства ----------

export const PRODUCTION_KEY = 'production';

/**
 * Наши реквизиты: производство печатает их в отгрузках (Otpremnica).
 * Правила «это мы» на накладных живут в supplier-match.ts и от этих полей не зависят.
 */
export interface ProductionSettings {
  name: string;
  legalName: string;
  /** Юридический адрес (по PIB). */
  address: string;
  /** Адрес площадки — его печатаем в документах, если он не совпадает с юридическим. */
  siteAddress: string;
  pib: string;
  mb: string;
  gln: string;
  phone: string;
  email: string;
  accounts: string[];
  note: string;
}

/** Реквизиты из живых документов: фактуры RE, блоки получателя WFC, бланк Otpremnica. */
export const PRODUCTION_DEFAULTS: ProductionSettings = config.pilot ? {
  name: 'Учебный цех', legalName: 'Учебный цех', address: 'Тестовая, 1', siteAddress: '',
  pib: '000000000', mb: '00000000', gln: '', phone: '', email: '', accounts: [], note: 'Тест',
} : {
  name: 'Mix Markt Gastro',
  legalName: 'MIX MARKT GASTRO DOO SMEDEREVO-SKOBALJ',
  address: 'Karađorđeva 5, 11322 Smederevo',
  // Строка как в печатном образце Otpremnica: отгрузка печатает адрес площадки дословно.
  siteAddress: '11070 Beograd (Novi Beograd) Bulevar Arsenija Carnojevica 30A st. 1VP',
  pib: '114917301',
  mb: '22090208',
  gln: '',
  phone: '',
  email: '',
  accounts: ['170-003007091300003'],
  note: '',
};

/** Ключа нет (старая строка настроек) — берём эталон; очистили руками — остаётся пустым. */
const text = (raw: unknown, fallback: string, max: number, label: string, required = false): string => {
  if (raw === undefined || raw === null) return fallback;
  const s = String(raw).replace(/\s+/g, ' ').trim();
  if (s.length > max) throw new ApiError(400, `«${label}» — не больше ${max} символов`);
  if (!s && required) throw new ApiError(400, `«${label}» не может быть пустым`);
  return s;
};

/** PIB/MB/GLN храним цифрами: в документах они печатаются с разделителями, в коде — нет. */
const digits = (raw: unknown, fallback: string, len: number, label: string, required = false): string => {
  if (raw === undefined || raw === null) return fallback;
  const s = String(raw).replace(/\D+/g, '');
  if (!s) {
    if (required) throw new ApiError(400, `«${label}» не может быть пустым`);
    return '';
  }
  if (s.length !== len) throw new ApiError(400, `«${label}»: ${len} цифр, получено ${s.length}`);
  return s;
};

export function normalizeProduction(raw: unknown): ProductionSettings {
  const o = (raw ?? {}) as Record<string, unknown>;
  // Ключа нет вовсе — эталонные счета; пустой массив — счета очистили вручную.
  const rawAccounts = Array.isArray(o.accounts) ? o.accounts : PRODUCTION_DEFAULTS.accounts;
  const accounts = rawAccounts
    .map((a) => String(a ?? '').replace(/\s+/g, ' ').trim())
    .filter(Boolean)
    .slice(0, 6);
  return {
    name: text(o.name, PRODUCTION_DEFAULTS.name, 120, 'Название', true),
    legalName: text(o.legalName, PRODUCTION_DEFAULTS.legalName, 160, 'Юридическое название', true),
    address: text(o.address, PRODUCTION_DEFAULTS.address, 240, 'Юридический адрес', true),
    siteAddress: text(o.siteAddress, PRODUCTION_DEFAULTS.siteAddress, 240, 'Адрес площадки'),
    pib: digits(o.pib, PRODUCTION_DEFAULTS.pib, 9, 'PIB', true),
    mb: digits(o.mb, PRODUCTION_DEFAULTS.mb, 8, 'MB', true),
    gln: digits(o.gln, PRODUCTION_DEFAULTS.gln, 13, 'GLN'),
    phone: text(o.phone, PRODUCTION_DEFAULTS.phone, 60, 'Телефон'),
    email: text(o.email, PRODUCTION_DEFAULTS.email, 120, 'Почта'),
    accounts,
    note: text(o.note, PRODUCTION_DEFAULTS.note, 500, 'Примечание'),
  };
}

export async function productionSettings(client: typeof pool | import('pg').PoolClient = pool): Promise<ProductionSettings> {
  const { rows } = await client.query('select value from app_settings where key = $1', [PRODUCTION_KEY]);
  if (!rows.length) return { ...PRODUCTION_DEFAULTS };
  return normalizeProduction(rows[0].value);
}

export async function saveProductionSettings(
  next: ProductionSettings,
  actor: Actor
): Promise<ProductionSettings> {
  await pool.query(
    `insert into app_settings (key, value, updated_at, updated_by)
     values ($1, $2::jsonb, now(), $3)
     on conflict (key) do update
        set value = excluded.value, updated_at = now(), updated_by = excluded.updated_by`,
    [PRODUCTION_KEY, JSON.stringify(next), actor?.login ?? 'system']
  );
  return next;
}


// ============ ФИКСАЦИЯ ДОКУМЕНТОВ ============

// ---------- труд ----------

export const LABOR_KEY = 'labor';

/** Средняя зарплата сотрудника за месяц при 40-часовой рабочей неделе. */
export interface LaborSettings {
  monthlySalary: number;
}

/** Норма часов в месяц: 40 ч × 52 недели ÷ 12 месяцев. */
export const LABOR_MONTHLY_HOURS = (40 * 52) / 12;

export const LABOR_DEFAULTS: LaborSettings = { monthlySalary: 0 };

export function normalizeLabor(raw: unknown): LaborSettings {
  const o = (raw ?? {}) as Record<string, unknown>;
  const value = o.monthlySalary === undefined ? LABOR_DEFAULTS.monthlySalary : Number(o.monthlySalary);
  if (!Number.isFinite(value) || value < 0 || value > 100_000_000) {
    throw new ApiError(400, '«Средняя зарплата»: число от 0 до 100 000 000');
  }
  return { monthlySalary: Math.round(value * 100) / 100 };
}

export async function laborSettings(): Promise<LaborSettings> {
  const { rows } = await pool.query('select value from app_settings where key = $1', [LABOR_KEY]);
  if (!rows.length) return { ...LABOR_DEFAULTS };
  try {
    return normalizeLabor(rows[0].value);
  } catch {
    return { ...LABOR_DEFAULTS };
  }
}

export async function saveLaborSettings(next: LaborSettings, actor: Actor): Promise<LaborSettings> {
  await pool.query(
    `insert into app_settings (key, value, updated_at, updated_by)
     values ($1, $2::jsonb, now(), $3)
     on conflict (key) do update
        set value = excluded.value, updated_at = now(), updated_by = excluded.updated_by`,
    [LABOR_KEY, JSON.stringify(next), actor?.login ?? 'system']
  );
  return next;
}

// ---------- накладные расходы производства ----------

export const OVERHEADS_KEY = 'overheads';

/**
 * Постоянные месячные расходы производства. Разносятся на период
 * пропорционально календарным дням и добавляются к сырью и труду.
 */
export interface OverheadSettings {
  rentMonthly: number;
  electricityMonthly: number;
  taxesMonthly: number;
  salaryOtherMonthly: number;
  otherMonthly: number;
}

export const OVERHEADS_DEFAULTS: OverheadSettings = {
  rentMonthly: 0,
  electricityMonthly: 0,
  taxesMonthly: 0,
  salaryOtherMonthly: 0,
  otherMonthly: 0,
};

const OVERHEAD_FIELDS: { key: keyof OverheadSettings; label: string }[] = [
  { key: 'rentMonthly', label: 'Аренда' },
  { key: 'electricityMonthly', label: 'Электричество' },
  { key: 'taxesMonthly', label: 'Налоги' },
  { key: 'salaryOtherMonthly', label: 'Зарплата (прочие)' },
  { key: 'otherMonthly', label: 'Прочее' },
];

export function normalizeOverheads(raw: unknown): OverheadSettings {
  const o = (raw ?? {}) as Record<string, unknown>;
  const out = { ...OVERHEADS_DEFAULTS };
  for (const { key, label } of OVERHEAD_FIELDS) {
    if (o[key] === undefined) continue;
    const value = Number(o[key]);
    if (!Number.isFinite(value) || value < 0 || value > 100_000_000) {
      throw new ApiError(400, `«${label}»: число от 0 до 100 000 000`);
    }
    out[key] = Math.round(value * 100) / 100;
  }
  return out;
}

export function overheadMonthlyTotal(settings: OverheadSettings): number {
  return Math.round(
    (settings.rentMonthly +
      settings.electricityMonthly +
      settings.taxesMonthly +
      settings.salaryOtherMonthly +
      settings.otherMonthly) *
      100
  ) / 100;
}

export async function overheadSettings(): Promise<OverheadSettings> {
  const { rows } = await pool.query('select value from app_settings where key = $1', [OVERHEADS_KEY]);
  if (!rows.length) return { ...OVERHEADS_DEFAULTS };
  try {
    return normalizeOverheads(rows[0].value);
  } catch {
    return { ...OVERHEADS_DEFAULTS };
  }
}

export async function saveOverheadSettings(next: OverheadSettings, actor: Actor): Promise<OverheadSettings> {
  await pool.query(
    `insert into app_settings (key, value, updated_at, updated_by)
     values ($1, $2::jsonb, now(), $3)
     on conflict (key) do update
        set value = excluded.value, updated_at = now(), updated_by = excluded.updated_by`,
    [OVERHEADS_KEY, JSON.stringify(next), actor?.login ?? 'system']
  );
  return next;
}

// ---------- фиксация документов ----------

export const DOCUMENTS_KEY = 'documents';

/** Когда выписывать Otpremnica: в 23:59 дня доставки по умолчанию. */
export interface DocumentsSettings {
  /** Время фиксации по Белграду, HH:MM. */
  issueTime: string;
}

export const DOCUMENTS_DEFAULTS: DocumentsSettings = {
  issueTime: process.env.ORDER_DOC_ISSUE_TIME ?? '23:59',
};

const TIME_RE = /^([01]\d|2[0-3]):[0-5]\d$/;

export function normalizeDocuments(raw: unknown): DocumentsSettings {
  const o = (raw ?? {}) as Record<string, unknown>;
  const time = o.issueTime === undefined ? DOCUMENTS_DEFAULTS.issueTime : String(o.issueTime ?? '').trim();
  if (!TIME_RE.test(time)) throw new ApiError(400, '«Время фиксации»: формат HH:MM (00:00–23:59)');
  return { issueTime: time };
}

export async function documentsSettings(): Promise<DocumentsSettings> {
  const { rows } = await pool.query('select value from app_settings where key = $1', [DOCUMENTS_KEY]);
  if (!rows.length) return { ...DOCUMENTS_DEFAULTS };
  try {
    return normalizeDocuments(rows[0].value);
  } catch {
    return { ...DOCUMENTS_DEFAULTS };
  }
}

export async function saveDocumentsSettings(next: DocumentsSettings, actor: Actor): Promise<DocumentsSettings> {
  await pool.query(
    `insert into app_settings (key, value, updated_at, updated_by)
     values ($1, $2::jsonb, now(), $3)
     on conflict (key) do update set value = excluded.value, updated_at = now(), updated_by = excluded.updated_by`,
    [DOCUMENTS_KEY, JSON.stringify(next), actor?.login ?? 'system']
  );
  return next;
}


// ============ ОБНОВЛЕНИЕ ИЗ EXCEL ============

export const SHEET_KEY = 'sheet';

/** Как часто автоматически опрашивать Google-таблицу (минуты; 0 — только вручную). */
export interface SheetSettings {
  syncMinutes: number;
}

export const SHEET_DEFAULTS: SheetSettings = {
  syncMinutes: Number(process.env.SHEET_SYNC_MINUTES ?? 10),
};

export function normalizeSheet(raw: unknown): SheetSettings {
  const o = (raw ?? {}) as Record<string, unknown>;
  const rawValue = o.syncMinutes === undefined ? SHEET_DEFAULTS.syncMinutes : Number(o.syncMinutes);
  if (!Number.isInteger(rawValue) || rawValue < 0 || rawValue > 1440) {
    throw new ApiError(400, '«Обновление из Excel»: целое число минут от 0 до 1440 (0 — только вручную)');
  }
  return { syncMinutes: rawValue };
}

export async function sheetSettings(): Promise<SheetSettings> {
  const { rows } = await pool.query('select value from app_settings where key = $1', [SHEET_KEY]);
  if (!rows.length) return { ...SHEET_DEFAULTS };
  try {
    return normalizeSheet(rows[0].value);
  } catch {
    return { ...SHEET_DEFAULTS };
  }
}

export async function saveSheetSettings(next: SheetSettings, actor: Actor): Promise<SheetSettings> {
  await pool.query(
    `insert into app_settings (key, value, updated_at, updated_by)
     values ($1, $2::jsonb, now(), $3)
     on conflict (key) do update set value = excluded.value, updated_at = now(), updated_by = excluded.updated_by`,
    [SHEET_KEY, JSON.stringify(next), actor?.login ?? 'system']
  );
  return next;
}

// ---------- правила сроков готовой продукции ----------

export const FINISHED_EXPIRY_KEY = 'finished_expiry';

/** Правила сроков годности готовой продукции: предупреждение, запас к отгрузке, день окончания. */
export interface FinishedExpirySettings {
  /** За сколько дней до окончания срока партия считается «скоро истекает» (0..30). */
  warningDays: number;
  /** Минимальный запас дней после даты доставки при отгрузке готовой продукции (0..365). */
  minShelfDaysOnShip: number;
  /** День окончания срока ещё годен: просрочка наступает на следующий день. */
  expiryDateInclusive: boolean;
}

export const FINISHED_EXPIRY_DEFAULTS: FinishedExpirySettings = {
  warningDays: 3,
  minShelfDaysOnShip: 0,
  expiryDateInclusive: false,
};

export function normalizeFinishedExpiry(raw: unknown): FinishedExpirySettings {
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new ApiError(400, 'Ожидается объект настроек сроков годности');
  }
  const o = raw as Record<string, unknown>;
  const warning = o.warningDays === undefined ? FINISHED_EXPIRY_DEFAULTS.warningDays : o.warningDays;
  if (typeof warning !== 'number' || !Number.isInteger(warning) || warning < 0 || warning > 30) {
    throw new ApiError(400, '«Дней до истечения срока»: целое число от 0 до 30');
  }
  const minShelf = o.minShelfDaysOnShip === undefined ? FINISHED_EXPIRY_DEFAULTS.minShelfDaysOnShip : o.minShelfDaysOnShip;
  if (typeof minShelf !== 'number' || !Number.isInteger(minShelf) || minShelf < 0 || minShelf > 365) {
    throw new ApiError(400, '«Минимальный запас дней к отгрузке»: целое число от 0 до 365');
  }
  const inclusive = o.expiryDateInclusive === undefined ? FINISHED_EXPIRY_DEFAULTS.expiryDateInclusive : o.expiryDateInclusive;
  if (typeof inclusive !== 'boolean') {
    throw new ApiError(400, '«День окончания срока годен»: логическое значение true или false');
  }
  return { warningDays: warning, minShelfDaysOnShip: minShelf, expiryDateInclusive: inclusive };
}

export async function finishedExpirySettings(
  client: typeof pool | import('pg').PoolClient = pool
): Promise<FinishedExpirySettings> {
  const { rows } = await client.query('select value from app_settings where key = $1', [FINISHED_EXPIRY_KEY]);
  if (!rows.length) return { ...FINISHED_EXPIRY_DEFAULTS };
  try {
    return normalizeFinishedExpiry(rows[0].value);
  } catch {
    return { ...FINISHED_EXPIRY_DEFAULTS };
  }
}

export async function saveFinishedExpirySettings(
  next: FinishedExpirySettings,
  actor: Actor
): Promise<FinishedExpirySettings> {
  await pool.query(
    `insert into app_settings (key, value, updated_at, updated_by)
     values ($1, $2::jsonb, now(), $3)
     on conflict (key) do update set value = excluded.value, updated_at = now(), updated_by = excluded.updated_by`,
    [FINISHED_EXPIRY_KEY, JSON.stringify(next), actor?.login ?? 'system']
  );
  return next;
}
