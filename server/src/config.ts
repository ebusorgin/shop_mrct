import * as path from 'path';
import * as dotenv from 'dotenv';

// .env лежит в корне сервера (рядом с src/)
if (process.env.MIX_ENV !== 'pilot') dotenv.config({ path: path.resolve(__dirname, '..', '.env') });

const pilot = process.env.MIX_ENV === 'pilot';
// До создания пулов. Стенд работает только с заранее подготовленным локальным кластером.
if (pilot && (process.env.PGHOST !== '/run/mixpilot-db' || process.env.PGPORT !== '5544' ||
    process.env.PGUSER !== 'mixpilot' || process.env.PGDATABASE !== 'mixpilot_crm' ||
    process.env.PG_SHEETS_DATABASE !== 'mixpilot_sheets')) {
  throw new Error('Старт отменён: неверное подключение к БД стенда');
}
if (!pilot && process.env.PGUSER === 'mixpilot') throw new Error('Для стенда требуется MIX_ENV=pilot');

function enabled(key: string): boolean {
  const value = process.env[key];
  if (value === undefined) return !pilot;
  if (value !== 'true' && value !== 'false') throw new Error(`Ожидается true или false в ${key}`);
  return value === 'true';
}

/** TRUST_PROXY: пусто/false — не доверять, 1/2/… — число прокси, true — доверять всем. */
function parseTrustProxy(): boolean | number | string {
  const raw = (process.env.TRUST_PROXY ?? '').trim();
  if (!raw || raw === 'false') return false;
  if (raw === 'true') return true;
  const hops = Number(raw);
  return Number.isInteger(hops) ? hops : raw;
}

/** COOKIE_SECURE: true/false — принудительно; не задан — Secure по фактическому HTTPS. */
function parseCookieSecure(): boolean | 'auto' {
  const raw = (process.env.COOKIE_SECURE ?? '').trim();
  if (raw === 'true') return true;
  if (raw === 'false') return false;
  return 'auto';
}

export const config = {
  pilot,
  /** Партионный учёт: включён на стенде и на проде через BATCH_ACCOUNTING=true. */
  get batch(): boolean {
    return this.pilot || process.env.BATCH_ACCOUNTING === 'true';
  },
  jobs: {
    importQueue: enabled('IMPORT_QUEUE_ENABLED') && !pilot,
    documents: enabled('DOCUMENT_SCHEDULER_ENABLED'),
    sheetWatcher: enabled('SHEET_WATCHER_ENABLED') && !pilot,
    push: enabled('PUSH_ENABLED') && !pilot,
    expiry: enabled('EXPIRY_WATCHER_ENABLED'),
  },
  port: Number(process.env.PORT ?? 4000),
  // интерфейс прослушивания: за nginx на сервере — 127.0.0.1, для доступа по LAN — 0.0.0.0 (по умолчанию)
  host: process.env.HOST ?? '0.0.0.0',
  // Доверие X-Forwarded-For: 1 — один TLS-прокси перед приложением. Без прокси оставить пустым.
  trustProxy: parseTrustProxy(),
  // Secure у cookie сессии: true/false — принудительно, 'auto' — по HTTPS-запросу.
  cookieSecure: pilot ? true : parseCookieSecure(),
  allowNegativeStock: (process.env.ALLOW_NEGATIVE_STOCK ?? 'false') === 'true',
  sqlFile: path.resolve(__dirname, '..', 'sql', 'init.sql'),
  // каталог версионированных миграций (применяются после init.sql, см. src/init-db.ts);
  // сборка копирует весь sql/ вместе с подкаталогами: cpSync('sql','dist/sql',{recursive:true})
  migrationsDir: path.resolve(__dirname, '..', 'sql', 'migrations'),
  // GPT-парсинг входящих накладных (ключ только на сервере!)
  openaiKey: pilot ? '' : process.env.OPENAI_API_KEY ?? '',
  openaiModel: process.env.OPENAI_MODEL ?? 'gpt-4o-mini',
  uploadsDir: path.resolve(__dirname, '..', 'uploads', 'waybills'),
  // ключ сервисного аккаунта Google для чтения таблицы «Микс Маркт Гастро»
  googleCredentials: path.resolve(__dirname, '..', 'credentials.json'),
  // отдельная база для скачанных листов Google-таблицы (не смешивается с данными CRM)
  sheetsDatabase: process.env.PG_SHEETS_DATABASE ?? 'mixmarkt_sheets',
  // автоопрос Google-таблицы для уведомлений об изменениях (минуты; 0 — выключено)
  sheetSyncMinutes: Number(process.env.SHEET_SYNC_MINUTES ?? 10),
  sheetsSqlFile: path.resolve(__dirname, '..', 'sql', 'sheets-init.sql'),
  // прод-режим: сервер раздаёт собранный Angular-клиент (client/dist/crm/browser)
  clientDir: process.env.CLIENT_DIR ?? path.resolve(__dirname, '..', '..', 'client', 'dist', 'crm', 'browser'),
  // вход в CRM: срок сессии и первый администратор (создаётся, только пока таблица users пуста)
  sessionDays: Number(process.env.AUTH_SESSION_DAYS ?? 7),
  authAdminLogin: process.env.AUTH_ADMIN_LOGIN ?? 'admin',
  authAdminPassword: process.env.AUTH_ADMIN_PASSWORD ?? '',
};
