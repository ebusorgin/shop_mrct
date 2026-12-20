import { after, before, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { once } from 'node:events';
import { mkdtempSync, rmSync } from 'node:fs';
import type { Server } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Client, type Pool } from 'pg';
import { config } from '../../src/config';

// Импортировать модули приложения только внутри тестов и хуков. Пулы читают
// настройки при загрузке. У каждой серии свои две локальные БД и свой каталог.
export function accountingFixture() {
  const crm = 'mix_test_accounting_' + randomBytes(6).toString('hex');
  const sheets = crm + '_sheets';
  const created: string[] = [];
  let admin: Client;
  let storage: string;
  let pool: Pool;
  let cache: Pool;
  let server: Server;
  let url: string;
  let date: string;
  let later: string;
  let cabbage: number;
  let gram: number;

  before(async () => {
    assert.equal(config.pilot, false, 'Не запускать на стенде');
    const host = process.env.PGHOST || '127.0.0.1';
    const port = Number(process.env.PGPORT || 5432);
    assert.ok(['127.0.0.1', 'localhost', '::1'].includes(host) && port !== 5544, 'Только локальный PostgreSQL');
    admin = new Client({ host, port, database: 'postgres', user: process.env.PGUSER ?? 'postgres',
      password: process.env.PGPASSWORD ?? 'postgres' });
    await admin.connect();
    for (const db of [crm, sheets]) {
      await admin.query('create database ' + db);
      created.push(db);
    }

    storage = mkdtempSync(join(tmpdir(), 'mix-accounting-'));
    Object.assign(process.env, { PGHOST: host, PGPORT: String(port), PGDATABASE: crm, DB_POOL_MAX: '6', LOG_LEVEL: 'silent' });
    config.pilot = true;
    config.sheetsDatabase = sheets;
    config.uploadsDir = storage;
    config.allowNegativeStock = false;
    config.jobs = { importQueue: false, documents: false, sheetWatcher: false, push: false, expiry: false };
    config.openaiKey = '';
    for (const role of ['ADMIN', 'OFFICE', 'NORTH', 'SOUTH']) {
      process.env[`PILOT_${role}_PASSWORD`] = randomBytes(16).toString('hex');
    }
    ({ pool } = await import('../../src/db'));
    const { sheetsPool, initSheetsDb } = await import('../../src/db-sheets');
    cache = sheetsPool;
    assert.equal((await pool.query('select current_database() db')).rows[0].db, crm);
    assert.equal((await cache.query('select current_database() db')).rows[0].db, sheets);
    await initSheetsDb();
    const { createApp } = await import('../../src/app');
    server = createApp().listen(0, '127.0.0.1');
    await once(server, 'listening');
    const addr = server.address();
    assert.ok(addr && typeof addr !== 'string');
    url = 'http://127.0.0.1:' + addr.port;
  });

  beforeEach(async () => {
    // Меняются и заголовки, и движения, и нумерация. Полностью изолируем примеры.
    const { rows: [state] } = await pool.query(`
      select current_database() db, string_agg(quote_ident(tablename), ',') tables
      from pg_tables where schemaname='public' and tablename<>'schema_migrations'`);
    assert.equal(state.db, crm);
    if (state.tables) await pool.query('truncate table ' + state.tables + ' restart identity');
    await cache.query('truncate table google_sheet_tabs, google_sheets, google_sheet_manual_links');
    const { seedPilot } = await import('../../src/seed');
    assert.equal(await seedPilot(), true);
    const { rows: [data] } = await pool.query(`
      select id, unit_id, (select min(delivery_date)::text from store_orders) as date, (current_date+14)::text later
        from materials where name='Капуста'`);
    date = data.date;
    later = data.later;
    // В демо срок моркови раньше даты доставки. Здесь отдельно задаём случаи с истёкшим сроком.
    await pool.query("update stock_lots set expires_on=$1 where supplier_batch='M-01'", [later]);
    cabbage = data.id;
    gram = data.unit_id;
  });

  after(async () => {
    if (server) await new Promise<void>(resolve => server.close(() => resolve()));
    await Promise.all([pool?.end(), cache?.end()]);
    try {
      for (const db of created) await admin.query('drop database ' + db);
    } finally {
      await admin?.end();
      if (storage) rmSync(storage, { recursive: true });
    }
  });

  async function api(role: 'north' | 'south' | 'office' | 'admin', path: string, body?: object, method = body ? 'POST' : 'GET', key?: string) {
    const { SESSION_COOKIE, createSession } = await import('../../src/services/auth');
    const user = (await pool.query('select id from users where login=$1', ['pilot-' + role])).rows[0];
    const { token } = await createSession(user.id, 'integration-test');
    return fetch(url + '/api/' + path, {
      method, redirect: 'error',
      headers: { ...(key ? { 'Idempotency-Key': key } : {}), 'content-type': 'application/json', cookie: SESSION_COOKIE + '=' + token },
      body: body ? JSON.stringify(body) : undefined,
    });
  }

  async function balances() {
    return (await pool.query(`
      select m.name, s.qty::float8 qty, s.avg_cost::float8 cost,
             (select sum(qty)::float8 from movements where product_id=m.id) journal,
             (select sum(qty_left)::float8 from stock_lots where product_id=m.id and status='active') lots
        from materials m left join stock s on s.product_id=m.id order by m.id`)).rows;
  }

  function invoice() {
    return {
      number: 'TEST-IMPORT', supplier: 'Учебная ферма', docDate: null, fileName: null, storedFile: null,
      currency: null, supplierPib: null, docTotals: { net: 100, vat: null, gross: null },
      items: [{ rawName: 'Капуста', productId: cabbage, qty: 100, unitId: gram, price: 1,
        supplierBatch: 'B-21', expiresOn: date }],
    };
  }

  async function sheetForNorth(kilos: string) {
    const { GOOGLE_SHEET_ID } = await import('../../src/services/google-sheet');
    const sku = (await pool.query('select id from product_skus where qty_base=450')).rows[0].id;
    const [year, month, day] = date.split('-');
    const tab = day + '.' + month;
    const rows = [
      ['Доставка ' + tab + '.' + year],
      ['Продукт', 'Ед-ца изм-я', 'Min Заказ', '901'],
      ['Салат', 'кг', '', kilos],
    ];
    await cache.query(`insert into google_sheets(spreadsheet_id,title,url,synced_at)
      values ($1,'Тест','https://example.invalid',now())`, [GOOGLE_SHEET_ID]);
    await cache.query(`insert into google_sheet_tabs(spreadsheet_id,position,name,width,rows,links)
      values($1,0,$2,4,$3,$4)`, [GOOGLE_SHEET_ID, tab, JSON.stringify(rows), JSON.stringify([null, null, sku])]);
  }

  async function northQty() {
    return (await pool.query(`select i.qty::int from store_orders o join store_order_items i on i.order_id=o.id
      where o.store_id=901 and o.delivery_date=$1`, [date])).rows.map(r => r.qty);
  }

  return { api, balances, invoice, sheetForNorth, northQty,
    get pool() { return pool; }, get date() { return date; }, get later() { return later; },
    get cabbage() { return cabbage; }, get gram() { return gram; } };
}
