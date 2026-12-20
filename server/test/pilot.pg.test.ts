import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { randomBytes } from 'node:crypto';
import { Client } from 'pg';
import { config } from '../src/config';

// Отдельный процесс, как у остальных PG-тестов. Никогда не подключаемся к стенду.
const db = 'mixmarkt_test_pilot_' + randomBytes(6).toString('hex');
const admin = new Client({ database: 'postgres', user: process.env.PGUSER ?? 'postgres',
  password: process.env.PGPASSWORD ?? 'postgres' });
let created = false;
let storage: string;
let pool: typeof import('../src/db').pool;
let tx: typeof import('../src/db').tx;

before(async () => {
  assert.equal(config.pilot, false);
  await admin.connect();
  await admin.query('create database ' + db);
  created = true;
  process.env.PGDATABASE = db;
  storage = mkdtempSync(join(tmpdir(), 'mixpilot-'));
  config.uploadsDir = storage;
  for (const account of ['ADMIN', 'OFFICE', 'NORTH', 'SOUTH']) {
    process.env[`PILOT_${account}_PASSWORD`] = randomBytes(16).toString('hex');
  }
  ({ pool, tx } = await import('../src/db'));
  assert.equal((await pool.query('select current_database() db')).rows[0].db, db);
});

after(async () => {
  await pool?.end();
  if (created) await admin.query('drop database ' + db);
  await admin.end();
  if (storage) rmSync(storage, { recursive: true });
});

test('повторный запуск стенда сохраняет партии и цены, рабочие счета исключены', async () => {
  const { seedPilot } = await import('../src/seed');
  await assert.rejects(seedPilot(), /MIX_ENV=pilot/);
  config.pilot = true;
  assert.equal(await seedPilot(), true);
  const snapshot = async () => (await pool.query(`
    select m.id, l.id lot, s.qty::int, s.avg_cost, l.qty_left, l.waybill_item_id
      from materials m join stock s on s.product_id=m.id join stock_lots l on l.product_id=m.id order by m.id`)).rows;
  const before = await snapshot();
  assert.deepEqual(before.map(i => i.qty), [10000, 5000]);
  assert.equal(await seedPilot(), false);
  assert.deepEqual(await snapshot(), before);
  assert.equal((await pool.query('select * from users')).rowCount, 4);
  assert.equal((await pool.query('select 1 from stores')).rowCount, 2);
  assert.equal((await pool.query('select 1 from supplier_invoices')).rowCount, 0);
});

test('неизвестная годность остаётся заметной и не заменяется сроком рецептурной нормы', async () => {
  const { postWaybill, reverseWaybill } = await import('../src/routes/waybills');
  const { nearExpiryRows } = await import('../src/services/stock-expiry');
  const productId = (await pool.query("select id from materials where name='Капуста'")).rows[0].id;
  const unitId = (await pool.query("select id from units where code='г'")).rows[0].id;
  const id = await postWaybill({ number: 'UNKNOWN-EXPIRY', supplier: 'Тест', docDate: null },
    [{ productId, unitId, qty: 100, price: 1 }]);
  try {
    const rows = await nearExpiryRows();
    const lot = rows.find(r => r.productId === productId && r.status === 'unknown');
    assert.ok(lot);
    assert.ok(lot.lotId);
    assert.equal(lot.expiryDate, null);
    assert.equal(lot.expiryDays, null);
  } finally {
    await reverseWaybill(id, null);
  }
});

test('сторно по снимку двух строк и запрет отмены частично израсходованной партии', async () => {
  const { postWaybill, reverseWaybill } = await import('../src/routes/waybills');
  const { writeoffFifo } = await import('../src/services/stock');
  const productId = (await pool.query("select id from materials where name='Капуста'")).rows[0].id;
  const unitId = (await pool.query("select id from units where code='шт'")).rows[0].id;
  const stock = async () => (await pool.query('select qty::int, avg_cost::float8 from stock where product_id=$1', [productId])).rows[0];
  const initial = await stock();
  await tx(c => import('../src/services/stock').then(({ applyMovement }) =>
    applyMovement(c, { productId, type: 'adjustment', delta: 25000, comment: 'неразобранный начальный остаток' })));
  const withOpeningBalance = await stock();
  // Этот тест расходует вторую партию после исходной. Срок подтверждён и наступает позже неё.
  const expiresOn = (await pool.query('select (current_date+30)::text d')).rows[0].d;
  const item = { productId, unitId, qty: 1, price: 100, expiresOn };
  const post = (number: string) => postWaybill({ number, supplier: 'Тест', docDate: null }, [item, item]);
  const id = await post('A');
  assert.equal((await stock()).qty, withOpeningBalance.qty + 1000);
  const lots = await pool.query('select waybill_item_id from stock_lots where doc_id=$1', [id]);
  assert.equal(new Set(lots.rows.map(l => l.waybill_item_id)).size, 2);
  await pool.query('update materials set g_per_pcs=600 where id=$1', [productId]);
  await reverseWaybill(id, null);
  assert.deepEqual(await stock(), withOpeningBalance);
  await tx(c => import('../src/services/stock').then(({ applyMovement }) =>
    applyMovement(c, { productId, type: 'adjustment', delta: -25000, comment: 'восстановление тестовой сверки' })));
  await assert.rejects(reverseWaybill(id, null), /уже отменена/);
  const first = await post('B');
  await tx(c => writeoffFifo(c, { productId, qty: 10001 }));
  await post('C');
  const balance = await stock();
  await assert.rejects(reverseWaybill(first, null), /уже использована/);
  assert.deepEqual(await stock(), balance);
});

test('обычный запуск загружает прежние справочники, старый приход читается и отменяется', async () => {
  config.pilot = false;
  const { initDb } = await import('../src/init-db');
  const { postWaybill, reverseWaybill } = await import('../src/routes/waybills');
  await initDb();
  assert.ok((await pool.query('select 1 from supplier_invoices')).rows.length > 0);
  const { rows: [row] } = await pool.query('select id, unit_id from materials order by id limit 1');
  const id = await postWaybill({ number: 'legacy', supplier: 'Тест', docDate: null },
    [{ productId: row.id, unitId: row.unit_id, qty: 120, price: 1 }]);
  assert.equal((await pool.query('select stock_qty from waybill_items where waybill_id=$1', [id])).rows[0].stock_qty, null);
  assert.equal(await reverseWaybill(id, null), 1);
});
