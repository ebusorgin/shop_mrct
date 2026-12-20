// Этап 1: реестр склада готовой продукции и сроки годности (только чтение).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { accountingFixture } from './helpers/accounting';
import { productionScenario } from './helpers/production';

const f = accountingFixture();
const p = productionScenario(f);

async function skus() {
  const rows = (await f.pool.query('select id, qty_base from product_skus order by id')).rows;
  return {
    sku450: rows.find(r => Number(r.qty_base) === 450)!.id as number,
    sku1000: rows.find(r => Number(r.qty_base) === 1000)!.id as number,
  };
}

const stock = (query = '', role: 'office' | 'admin' = 'office') =>
  p.read(f.api(role, 'production/stock' + (query ? '?' + query : '')));
const stockStatus = (query = '') =>
  f.api('office', 'production/stock' + (query ? '?' + query : ''));

test('Этап 1 · распределение партии: центр, транзит, частичная приёмка и карантин точки', async () => {
  const { sku450 } = await skus();
  await f.pool.query('update store_order_items set qty=8 where order_id=1');
  await p.confirm(1);
  const batch = await p.produce(1, sku450, { planned: 8, output: 8 });

  let data = await stock();
  assert.match(data.today, /^\d{4}-\d{2}-\d{2}$/);
  assert.equal(data.warningDays, 3);
  assert.equal(data.rows.length, 1);
  let row = data.rows[0];
  assert.equal(row.batchId, batch);
  assert.equal(row.name, 'Салат с морковью');
  assert.equal(row.unit, 'г');
  assert.equal(row.kind, 'sku');
  assert.equal(row.skuId, sku450);
  assert.equal(row.skuWeight, 450);
  assert.ok(Number.isInteger(row.productId) && row.productId > 0);
  assert.equal(row.orderId, 1);
  assert.equal(row.originStoreId, 901);
  assert.equal(row.originStore, 'Учебный Север');
  assert.equal(row.producedOn, data.today);
  assert.equal(row.expiresOn, f.later);
  assert.equal(row.expiryDays, (Date.parse(f.later) - Date.parse(data.today)) / 86400000);
  assert.equal(row.expiryStatus, 'ok');
  assert.deepEqual([row.qty, row.remaining, row.reserved], [8, 8, 0]);
  assert.equal(row.held, false);
  assert.equal(row.centralAvailable, 8);
  assert.deepEqual([row.transit, row.storeOnHand, row.storeFrozen, row.storeAvailable,
    row.storeQuarantined, row.storeUnresolved], [0, 0, 0, 0, 0, 0]);
  for (const field of ['batchId', 'skuId', 'skuWeight', 'productId', 'orderId', 'originStoreId',
    'expiryDays', 'qty', 'remaining', 'reserved', 'centralAvailable', 'transit', 'storeOnHand',
    'storeFrozen', 'storeAvailable', 'storeQuarantined', 'storeUnresolved', 'cost', 'unitCost']) {
    assert.equal(typeof row[field], 'number', field);
  }
  assert.ok(row.cost > 0);
  assert.ok(Math.abs(row.unitCost - row.cost / row.qty) < 1e-9);
  assert.deepEqual(data.totals, { batches: 1, expired: 0, soon: 0, quarantine: 0,
    centralAvailable: 8, reserved: 0, transit: 0, storeOnHand: 0, storeFrozen: 0, storeAvailable: 0 });

  // Отгрузка 5 из 8: остаток центра уменьшается, появляется транзит.
  await p.ship(1, batch, 5);
  row = (await stock()).rows[0];
  assert.deepEqual([row.remaining, row.reserved, row.centralAvailable], [3, 0, 3]);
  assert.deepEqual([row.transit, row.storeOnHand, row.storeAvailable], [5, 0, 0]);
  let card = await p.read(f.api('office', 'production/stock/' + batch));
  assert.equal(card.batch.batchId, batch);
  assert.equal(card.batch.transit, 5);
  assert.equal(card.locations.length, 1);
  let loc = card.locations[0];
  const { rows: [doc] } = await f.pool.query(`select concat(d.doc_year,'-',d.doc_no) as number,
      d.delivery_date::text as date, a.id as allocation_id
    from order_documents d join pilot_allocations a on a.document_id=d.id
    join pilot_store_balances h on h.allocation_id=a.id where h.batch_id=$1`, [batch]);
  assert.equal(doc.date, f.date);
  assert.equal(loc.allocationId, doc.allocation_id);
  assert.equal(loc.storeId, 901);
  assert.equal(loc.store, 'Учебный Север');
  assert.equal(loc.deliveryDate, f.date);
  assert.equal(loc.number, doc.number);
  assert.deepEqual([loc.inTransit, loc.accepted, loc.onHand, loc.frozen, loc.available], [5, 0, 0, 0, 0]);
  assert.deepEqual([loc.writtenOff, loc.returnedCenter, loc.adjusted, loc.shortage,
    loc.unresolved, loc.quarantined, loc.returned], [0, 0, 0, 0, 0, 0, 0]);
  assert.equal(loc.blocked, false);

  // Частичная приёмка: принято 3 из 5, остаток 2 остаётся открытым расхождением.
  const receipts = await p.read(f.api('north', 'receipts'));
  const rec = receipts.find((r: { batch: number }) => r.batch === batch);
  assert.ok(rec);
  const received = await p.read(f.api('north', 'receipts', {
    id: rec.id, accepted: 3, damaged: 0, refused: 0, excess: 0,
    reason: 'Не хватает двух упаковок', key: 'finished-receive-001',
  }));
  assert.deepEqual(received, { id: rec.id });

  data = await stock();
  row = data.rows[0];
  assert.deepEqual([row.remaining, row.reserved, row.centralAvailable], [3, 0, 3]);
  assert.deepEqual([row.transit, row.storeOnHand, row.storeFrozen, row.storeAvailable], [0, 3, 0, 3]);
  assert.deepEqual([row.storeQuarantined, row.storeUnresolved], [0, 2]);
  assert.deepEqual(data.totals, { batches: 1, expired: 0, soon: 0, quarantine: 1,
    centralAvailable: 3, reserved: 0, transit: 0, storeOnHand: 3, storeFrozen: 0, storeAvailable: 3 });
  card = await p.read(f.api('office', 'production/stock/' + batch));
  loc = card.locations[0];
  assert.deepEqual([loc.inTransit, loc.accepted, loc.onHand, loc.frozen, loc.available], [0, 3, 3, 0, 3]);
  assert.deepEqual([loc.unresolved, loc.shortage, loc.quarantined, loc.returned], [2, 0, 0, 0]);
  assert.deepEqual((await stock('status=quarantine')).rows.map((r: any) => r.batchId), [batch]);
  assert.deepEqual((await stock('status=expired')).rows, []);

  // Фильтр точки в карточке: чужая точка не показывает остатков.
  assert.deepEqual((await p.read(f.api('office', 'production/stock/' + batch + '?storeId=902'))).locations, []);
  assert.equal((await f.api('office', 'production/stock/' + batch + '?storeId=abc')).status, 400);

  // Карантин одной упаковки в точке: замороженный остаток растёт, доступный падает.
  await p.read(f.api('north', 'losses/hold', {
    allocationId: rec.id, qty: 1, reasonCode: 'spoilage',
    reason: 'Повреждена упаковка', key: 'finished-hold-001',
  }));
  data = await stock();
  row = data.rows[0];
  assert.deepEqual([row.remaining, row.reserved, row.centralAvailable], [3, 0, 3]);
  assert.deepEqual([row.storeOnHand, row.storeFrozen, row.storeAvailable], [3, 1, 2]);
  assert.deepEqual([row.storeUnresolved, row.storeQuarantined], [2, 0]);
  assert.equal(data.totals.storeFrozen, 1);
  assert.equal(data.totals.storeAvailable, 2);
  card = await p.read(f.api('office', 'production/stock/' + batch));
  loc = card.locations[0];
  assert.deepEqual([loc.onHand, loc.frozen, loc.available], [3, 1, 2]);
  assert.deepEqual((await stock('status=quarantine')).rows.map((r: any) => r.batchId), [batch]);
});

test('Этап 1 · границы срока: сегодня, +3, +4, карантин и окно 3 дня', async () => {
  const { sku450, sku1000 } = await skus();
  await f.pool.query('update store_order_items set qty=8 where order_id=1');
  await p.confirm(1);
  const batch = await p.produce(1, sku450, { planned: 8, output: 8 });
  const local = `(clock_timestamp() at time zone 'Europe/Belgrade')::date`;
  const setExpiry = (id: number, days: number) => f.pool.query(
    `update pilot_batches set produced_on = ${local} - 1, expires_on = ${local} + $2::int where id = $1`,
    [id, days]);
  const row = async () => (await stock()).rows[0];

  // Срок сегодня — просрочено, доступно в центре и в точке ноль.
  await setExpiry(batch, 0);
  let r = await row();
  assert.deepEqual([r.expiryStatus, r.expiryDays, r.centralAvailable, r.remaining], ['expired', 0, 0, 8]);
  assert.equal((await stock('status=expired')).totals.expired, 1);
  assert.deepEqual((await stock('status=soon')).rows, []);
  assert.deepEqual((await stock('status=ok')).rows, []);
  assert.deepEqual((await stock('status=quarantine')).rows, []);

  // Сегодня + 3 — скоро; доступность центра ещё есть.
  await setExpiry(batch, 3);
  r = await row();
  assert.deepEqual([r.expiryStatus, r.expiryDays, r.centralAvailable], ['soon', 3, 8]);
  assert.equal((await stock('status=soon')).totals.soon, 1);
  assert.deepEqual((await stock('status=ok')).rows, []);

  // Сегодня + 4 — годен.
  await setExpiry(batch, 4);
  r = await row();
  assert.deepEqual([r.expiryStatus, r.expiryDays, r.centralAvailable], ['ok', 4, 8]);
  assert.equal((await stock('status=ok')).totals.batches, 1);
  assert.deepEqual((await stock('status=soon')).rows, []);
  assert.deepEqual((await stock('status=quarantine')).rows, []);

  // Карантин партии обнуляет доступность центра и попадает в фильтр quarantine.
  await f.pool.query('update pilot_batches set held=true where id=$1', [batch]);
  r = await row();
  assert.deepEqual([r.held, r.expiryStatus, r.centralAvailable], [true, 'ok', 0]);
  const quarantine = await stock('status=quarantine');
  assert.deepEqual(quarantine.rows.map((x: any) => x.batchId), [batch]);
  assert.deepEqual(quarantine.totals, { batches: 1, expired: 0, soon: 0, quarantine: 1,
    centralAvailable: 0, reserved: 0, transit: 0, storeOnHand: 0, storeFrozen: 0, storeAvailable: 0 });

  // Отгружаем 2 в точку и принимаем полностью, затем проверяем срок и карантин уже в точке.
  await f.pool.query(
    `update pilot_batches set produced_on = ${local}, expires_on = $2, held = false where id = $1`,
    [batch, f.later]);
  await p.ship(1, batch, 2);
  const rec = (await p.read(f.api('north', 'receipts'))).find((x: any) => x.batch === batch);
  assert.ok(rec);
  await p.read(f.api('north', 'receipts', {
    id: rec.id, accepted: 2, damaged: 0, refused: 0, excess: 0, reason: '', key: 'finished-receive-002',
  }));

  await setExpiry(batch, 0);
  r = await row();
  assert.deepEqual([r.expiryStatus, r.centralAvailable, r.storeOnHand, r.storeAvailable], ['expired', 0, 2, 0]);
  let loc = (await p.read(f.api('office', 'production/stock/' + batch))).locations[0];
  assert.deepEqual([loc.onHand, loc.available, loc.blocked], [2, 0, true]);

  await setExpiry(batch, 3);
  r = await row();
  assert.deepEqual([r.expiryStatus, r.centralAvailable, r.storeOnHand, r.storeAvailable], ['soon', 6, 2, 2]);

  await f.pool.query('update pilot_batches set held=true where id=$1', [batch]);
  r = await row();
  assert.deepEqual([r.held, r.expiryStatus, r.centralAvailable, r.storeAvailable], [true, 'soon', 0, 0]);
  loc = (await p.read(f.api('office', 'production/stock/' + batch))).locations[0];
  assert.deepEqual([loc.onHand, loc.available, loc.blocked], [2, 0, true]);
  await setExpiry(batch, 0);

  // Вторая партия — «скоро»; сводка сроков сортирует по expiresOn и считает итоги до лимита.
  await p.confirm(2);
  const second = await p.produce(2, sku1000, { planned: 2, output: 2 });
  await setExpiry(second, 3);
  const expiry = await p.read(f.api('office', 'production/stock/expiry'));
  assert.match(expiry.today, /^\d{4}-\d{2}-\d{2}$/);
  assert.equal(expiry.warningDays, 3);
  assert.deepEqual(expiry.totals, { expired: 1, soon: 1, quarantine: 1 });
  assert.deepEqual(expiry.rows.map((x: any) => x.batchId), [batch, second]);
  assert.deepEqual(expiry.rows.map((x: any) => x.expiryStatus), ['expired', 'soon']);
  const short = await p.read(f.api('office', 'production/stock/expiry?limit=1'));
  assert.equal(short.rows.length, 1);
  assert.equal(short.rows[0].batchId, batch);
  assert.deepEqual(short.totals, { expired: 1, soon: 1, quarantine: 1 });
  assert.equal((await f.api('office', 'production/stock/expiry?limit=abc')).status, 400);
});

test('Этап 1 · фильтры и полные итоги до лимита', async () => {
  const { sku450, sku1000 } = await skus();
  await f.pool.query('update store_order_items set qty=8 where order_id=1');
  await p.confirm(1);
  const first = await p.produce(1, sku450, { planned: 8, output: 8 });
  await p.confirm(2);
  const second = await p.produce(2, sku1000, { planned: 2, output: 2 });
  // Отгрузка по одной упаковке создаёт строку остатка точки для фильтра storeId.
  await p.ship(1, first, 1);
  await p.ship(2, second, 1);
  const { rows: [dates] } = await f.pool.query(`select
    (clock_timestamp() at time zone 'Europe/Belgrade')::date::text as today,
    ((clock_timestamp() at time zone 'Europe/Belgrade')::date + 3)::text as d3,
    ((clock_timestamp() at time zone 'Europe/Belgrade')::date + 4)::text as d4`);
  await f.pool.query('update pilot_batches set expires_on=$1 where id=$2', [dates.d3, second]);
  await f.pool.query(
    `update pilot_batches set facts = jsonb_set(facts, '{name}', '"Салат Осенний"') where id=$1`, [first]);

  const all = await stock();
  assert.deepEqual(all.rows.map((r: any) => r.batchId), [second, first]);
  assert.deepEqual(all.totals, { batches: 2, expired: 0, soon: 1, quarantine: 0,
    centralAvailable: 8, reserved: 0, transit: 2, storeOnHand: 0, storeFrozen: 0, storeAvailable: 0 });
  for (const r of all.rows) {
    for (const field of ['qty', 'remaining', 'reserved', 'centralAvailable', 'cost', 'unitCost', 'expiryDays'])
      assert.equal(typeof r[field], 'number', field);
  }
  for (const value of Object.values(all.totals)) assert.equal(typeof value, 'number');

  const soon = await stock('status=soon');
  assert.deepEqual(soon.rows.map((r: any) => r.batchId), [second]);
  assert.deepEqual([soon.totals.batches, soon.totals.soon, soon.totals.centralAvailable, soon.totals.transit],
    [1, 1, 1, 1]);
  const ok = await stock('status=ok');
  assert.deepEqual(ok.rows.map((r: any) => r.batchId), [first]);
  assert.deepEqual([ok.totals.batches, ok.totals.soon, ok.totals.centralAvailable], [1, 0, 7]);
  const expired = await stock('status=expired');
  assert.deepEqual(expired.rows, []);
  assert.deepEqual(expired.totals, { batches: 0, expired: 0, soon: 0, quarantine: 0,
    centralAvailable: 0, reserved: 0, transit: 0, storeOnHand: 0, storeFrozen: 0, storeAvailable: 0 });
  const quarantine = await stock('status=quarantine');
  assert.deepEqual(quarantine.rows, []);
  assert.equal(quarantine.totals.quarantine, 0);

  assert.deepEqual((await stock('skuId=' + sku450)).rows.map((r: any) => r.batchId), [first]);
  assert.deepEqual((await stock('skuId=' + sku1000)).rows.map((r: any) => r.batchId), [second]);
  assert.equal((await stock('skuId=' + sku450)).totals.batches, 1);

  assert.deepEqual((await stock('storeId=901')).rows.map((r: any) => r.batchId), [first]);
  assert.deepEqual((await stock('storeId=902')).rows.map((r: any) => r.batchId), [second]);
  const missingStore = await stock('storeId=999');
  assert.deepEqual(missingStore.rows, []);
  assert.equal(missingStore.totals.batches, 0);

  assert.deepEqual((await stock('q=' + encodeURIComponent('Осенний'))).rows.map((r: any) => r.batchId), [first]);
  assert.deepEqual((await stock('q=' + encodeURIComponent('Салат'))).rows.map((r: any) => r.batchId), [second, first]);
  assert.deepEqual((await stock('q=' + second)).rows.map((r: any) => r.batchId), [second]);
  assert.deepEqual((await stock('q=' + encodeURIComponent('Юг'))).rows.map((r: any) => r.batchId), [second]);
  assert.deepEqual((await stock('q=' + encodeURIComponent('Плов'))).rows, []);

  assert.deepEqual((await stock('expiresFrom=' + dates.d3)).rows.map((r: any) => r.batchId), [second, first]);
  assert.deepEqual((await stock('expiresFrom=' + dates.d4)).rows.map((r: any) => r.batchId), [first]);
  assert.deepEqual((await stock('expiresTo=' + dates.d3)).rows.map((r: any) => r.batchId), [second]);
  const range = await stock('expiresFrom=' + dates.d3 + '&expiresTo=' + dates.d3);
  assert.deepEqual(range.rows.map((r: any) => r.batchId), [second]);
  assert.equal(range.totals.batches, 1);

  // Лимит режет строки, но итоги считаются по всем подходящим партиям.
  const limited = await stock('limit=1');
  assert.equal(limited.rows.length, 1);
  assert.equal(limited.rows[0].batchId, second);
  assert.deepEqual(limited.totals, all.totals);
  const limitedOk = await stock('limit=1&status=ok');
  assert.equal(limitedOk.rows.length, 1);
  assert.equal(limitedOk.rows[0].batchId, first);
  assert.deepEqual([limitedOk.totals.batches, limitedOk.totals.centralAvailable], [1, 7]);
  assert.equal((await stock('limit=0')).rows.length, 1, 'лимит не меньше 1');

  for (const query of ['status=bad', 'skuId=abc', 'skuId=0', 'skuId=1.5', 'storeId=-1',
    'storeId=abc', 'limit=abc', 'limit=1.5', 'expiresFrom=2026-02-30', 'expiresTo=not-a-date']) {
    assert.equal((await stockStatus(query)).status, 400, query);
  }
});

test('Этап 1 · карточка партии, происхождение, права и дашборд', async () => {
  const { sku450, sku1000 } = await skus();
  await p.confirm(1);
  const first = await p.produce(1, sku450, { planned: 2, output: 2 });
  await p.confirm(2);
  const second = await p.produce(2, sku1000, { planned: 2, output: 2 });
  const local = `(clock_timestamp() at time zone 'Europe/Belgrade')::date`;
  await f.pool.query(
    `update pilot_batches set produced_on = ${local} - 1, expires_on = ${local} where id=$1`, [first]);
  await f.pool.query(
    `update pilot_batches set produced_on = ${local}, expires_on = ${local} + 3 where id=$1`, [second]);

  // Неизвестная или неверная партия — 404, включая выход за предел int4.
  for (const path of ['production/stock/999999', 'production/stock/0',
    'production/stock/abc', 'production/stock/-1', 'production/stock/2147483648']) {
    assert.equal((await f.api('office', path)).status, 404, path);
  }
  const card = await p.read(f.api('office', 'production/stock/' + first));
  assert.equal(card.batch.batchId, first);
  assert.equal(card.batch.kind, 'sku');
  assert.equal(card.batch.expiryStatus, 'expired');
  assert.deepEqual(card.locations, []);

  // Происхождение партии показывает входы сырья и тары.
  const trace = await p.read(f.api('office', 'production/trace?batchId=' + first));
  assert.equal(trace.length, 1);
  assert.equal(trace[0].id, first);
  assert.ok(trace[0].inputs.length >= 2);
  assert.ok(trace[0].inputs.some((i: { name?: string }) => i.name === 'Капуста'));

  // Магазинная роль не видит склад готовой продукции; офис и администратор видят.
  for (const path of ['production/stock', 'production/stock/expiry', 'production/stock/' + first])
    assert.equal((await f.api('north', path)).status, 403, path);
  for (const role of ['office', 'admin'] as const) {
    assert.equal((await f.api(role, 'production/stock')).status, 200, role);
    assert.equal((await f.api(role, 'production/stock/expiry')).status, 200, role);
    assert.equal((await f.api(role, 'production/stock/' + first)).status, 200, role);
  }

  // Сводка сроков и дашборд.
  const expiry = await stock();
  assert.deepEqual(expiry.rows.map((r: any) => r.batchId), [first, second]);
  const summary = await p.read(f.api('office', 'production/stock/expiry'));
  assert.deepEqual(summary.totals, { expired: 1, soon: 1, quarantine: 0 });
  assert.deepEqual(summary.rows.map((r: any) => r.batchId), [first, second]);

  const dash = await p.read(f.api('office', 'dashboard'));
  assert.deepEqual(dash.finishedExpiry, { expired: 1, soon: 1, quarantine: 0 });
  assert.deepEqual(dash.finishedNearExpiry.map((r: any) => r.batchId), [first, second]);
  assert.ok('nearExpiry' in dash && 'expiry' in dash && 'stock' in dash && 'today' in dash
    && 'monthWaybills' in dash && 'lowStock' in dash);
  const compact = await p.read(f.api('office', 'dashboard?expiryLimit=1'));
  assert.equal(compact.finishedNearExpiry.length, 1);
  assert.equal(compact.finishedNearExpiry[0].batchId, first);
  assert.deepEqual(compact.finishedExpiry, { expired: 1, soon: 1, quarantine: 0 });
  assert.equal((await f.api('north', 'dashboard')).status, 403);

  // Заготовка (sku_id null) тоже видна как партия готовой продукции.
  const plan = await p.read(f.api('office', 'production/order?orderId=1'));
  const line = plan.lines[0];
  const prepCard = line.recipe.cards.find((card: { id: number }) => card.id !== line.nodeId);
  assert.ok(prepCard, 'в техкарте есть заготовка');
  const prepBatch = await p.produce(1, line.packagingId, {
    prepId: prepCard.id, planned: 1000, output: 1000,
  });
  const prep = (await stock()).rows.find((r: { batchId: number }) => r.batchId === prepBatch);
  assert.ok(prep);
  assert.equal(prep.kind, 'prep');
  assert.equal(prep.skuId, null);
  assert.equal(prep.skuWeight, null);
  assert.equal(prep.name, prepCard.name);
  assert.deepEqual((await stock('q=' + encodeURIComponent('Шинкованная'))).rows
    .map((r: { batchId: number }) => r.batchId), [prepBatch]);

  // Экранирование LIKE: символы % и _ ищутся буквально, а не как шаблон.
  await f.pool.query(
    `update pilot_batches set facts = jsonb_set(facts, '{name}', '"Салат 100% Акция_1"') where id=$1`,
    [first]);
  assert.deepEqual((await stock('q=' + encodeURIComponent('%'))).rows
    .map((r: { batchId: number }) => r.batchId), [first]);
  assert.deepEqual((await stock('q=' + encodeURIComponent('_'))).rows
    .map((r: { batchId: number }) => r.batchId), [first]);
  const clamped = await stock('limit=9999');
  assert.equal(clamped.rows.length, 3, 'limit ограничен сверху и не ломает выборку');
});
