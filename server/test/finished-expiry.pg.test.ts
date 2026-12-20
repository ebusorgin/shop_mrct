// Этап 3: правила сроков готовой продукции, уведомления и отчёт.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { accountingFixture } from './helpers/accounting';
import { productionScenario } from './helpers/production';

const f = accountingFixture();
const p = productionScenario(f);
const local = `(clock_timestamp() at time zone 'Europe/Belgrade')::date`;

async function skus() {
  const rows = (await f.pool.query('select id, qty_base from product_skus order by id')).rows;
  return {
    sku450: rows.find(r => Number(r.qty_base) === 450)!.id as number,
    sku1000: rows.find(r => Number(r.qty_base) === 1000)!.id as number,
  };
}

async function orderReady(orderId: number, qty: number) {
  await f.pool.query('update store_order_items set qty=$1 where order_id=$2', [qty, orderId]);
  await p.confirm(orderId);
}

const getSettings = (role: 'office' | 'admin' = 'office') =>
  p.read(f.api(role, 'settings/finished-expiry'));
const putSettings = (body: object, role: 'office' | 'admin' = 'office') =>
  f.api(role, 'settings/finished-expiry', body, 'PUT');
const stock = () => p.read(f.api('office', 'production/stock'));

test('Этап 3 · настройки сроков: значения по умолчанию, проверка, права и аудит', async () => {
  assert.deepEqual(await getSettings('office'),
    { warningDays: 3, minShelfDaysOnShip: 0, expiryDateInclusive: false });
  assert.deepEqual(await getSettings('admin'),
    { warningDays: 3, minShelfDaysOnShip: 0, expiryDateInclusive: false });
  assert.equal((await f.api('north', 'settings/finished-expiry')).status, 403);
  assert.equal((await putSettings({ warningDays: 5, minShelfDaysOnShip: 1, expiryDateInclusive: true }, 'north')).status, 403);

  const base = { warningDays: 3, minShelfDaysOnShip: 0, expiryDateInclusive: false };
  const bad = [
    { warningDays: -1 }, { warningDays: 31 }, { warningDays: 1.5 }, { warningDays: '3' },
    { warningDays: null },
    { minShelfDaysOnShip: -1 }, { minShelfDaysOnShip: 366 }, { minShelfDaysOnShip: 2.5 },
    { minShelfDaysOnShip: '2' }, { minShelfDaysOnShip: null },
    { expiryDateInclusive: 'true' }, { expiryDateInclusive: 1 }, { expiryDateInclusive: null },
  ];
  for (const extra of bad) {
    const res = await putSettings({ ...base, ...extra });
    assert.equal(res.status, 400, JSON.stringify(extra));
  }
  assert.equal((await putSettings([] as unknown as object)).status, 400);
  assert.equal((await putSettings({ ...base, warningDays: 0, minShelfDaysOnShip: 365, expiryDateInclusive: true })).status, 200);
  assert.deepEqual(await getSettings('office'),
    { warningDays: 0, minShelfDaysOnShip: 365, expiryDateInclusive: true });

  const next = { warningDays: 7, minShelfDaysOnShip: 2, expiryDateInclusive: true };
  assert.deepEqual(await p.read(putSettings(next)), next);
  assert.deepEqual(await getSettings('office'), next);
  assert.equal((await p.read(putSettings({ ...next, warningDays: 5 }, 'admin'))).warningDays, 5);
  const { rows: [saved] } = await f.pool.query(
    "select value from app_settings where key='finished_expiry'");
  assert.deepEqual(saved.value, { warningDays: 5, minShelfDaysOnShip: 2, expiryDateInclusive: true });
  const { rows: audit } = await f.pool.query(
    `select action, entity, entity_id, title, details from audit_log
      where entity_id='finished-expiry' order by id desc limit 1`);
  assert.equal(audit.length, 1);
  assert.equal(audit[0].action, 'update');
  assert.equal(audit[0].entity, 'setting');
  assert.match(audit[0].title, /^Сроки готовой продукции:/);
  assert.equal(audit[0].details.to.warningDays, 5);
  assert.equal(audit[0].details.from.warningDays, 7);
});

test('Этап 3 · окно предупреждения: настройка меняет статус, итоги и дашборд', async () => {
  const { sku450 } = await skus();
  await orderReady(1, 2);
  const { rows: [dates] } = await f.pool.query(
    `select (${local} + 5)::text as plus5`);
  const batch = await p.produce(1, sku450, { planned: 2, output: 2, expiresOn: dates.plus5 });

  let data = await stock();
  assert.equal(data.warningDays, 3);
  assert.equal(data.rows[0].expiryStatus, 'ok');
  assert.equal(data.totals.soon, 0);

  assert.equal((await putSettings({ warningDays: 7, minShelfDaysOnShip: 0, expiryDateInclusive: false })).status, 200);
  data = await stock();
  assert.equal(data.warningDays, 7);
  assert.equal(data.rows[0].batchId, batch);
  assert.equal(data.rows[0].expiryStatus, 'soon');
  assert.equal(data.totals.soon, 1);
  const expiry = await p.read(f.api('office', 'production/stock/expiry'));
  assert.equal(expiry.warningDays, 7);
  assert.deepEqual(expiry.totals, { expired: 0, soon: 1, quarantine: 0 });
  assert.deepEqual(expiry.rows.map((r: any) => r.batchId), [batch]);
  const dash = await p.read(f.api('office', 'dashboard'));
  assert.deepEqual(dash.finishedExpiry, { expired: 0, soon: 1, quarantine: 0 });
  assert.deepEqual(dash.finishedNearExpiry.map((r: any) => r.batchId), [batch]);

  assert.equal((await putSettings({ warningDays: 3, minShelfDaysOnShip: 0, expiryDateInclusive: false })).status, 200);
  data = await stock();
  assert.equal(data.warningDays, 3);
  assert.equal(data.rows[0].expiryStatus, 'ok');
  assert.equal(data.totals.soon, 0);

  // Испорченное значение в app_settings трактуется так же, как в сервисе: значения по умолчанию.
  await f.pool.query(`update app_settings set value=
    '{"warningDays":99,"minShelfDaysOnShip":366,"expiryDateInclusive":false}'::jsonb
    where key='finished_expiry'`);
  data = await stock();
  assert.equal(data.warningDays, 3);
  assert.equal(data.rows[0].expiryStatus, 'ok');
  assert.equal(data.totals.soon, 0);
  assert.deepEqual(await p.read(f.api('office', 'settings/finished-expiry')),
    { warningDays: 3, minShelfDaysOnShip: 0, expiryDateInclusive: false });
});

test('Этап 3 · день окончания срока: по умолчанию просрочен, включительно — годен', async () => {
  const { sku450, sku1000 } = await skus();
  await orderReady(1, 2);
  const shipped = await p.produce(1, sku450, { planned: 2, output: 2 });
  await p.ship(1, shipped, 2);
  await orderReady(2, 2);
  const central = await p.produce(2, sku1000, { planned: 2, output: 2 });
  await f.pool.query(
    `update pilot_batches set produced_on=${local}-2, expires_on=${local} where id=any($1::int[])`,
    [[shipped, central]]);

  const rec = (await p.read(f.api('north', 'receipts'))).find((x: any) => x.batch === shipped);
  assert.ok(rec);
  // По умолчанию день окончания срока уже просрочен.
  let receipts = await p.read(f.api('north', 'receipts'));
  assert.equal(receipts.find((x: any) => x.batch === shipped).blocked, true);
  let data = await stock();
  let rowShipped = data.rows.find((r: any) => r.batchId === shipped);
  let rowCentral = data.rows.find((r: any) => r.batchId === central);
  assert.deepEqual([rowShipped.expiryStatus, rowShipped.expiryDays, rowShipped.centralAvailable],
    ['expired', 0, 0]);
  assert.deepEqual([rowCentral.expiryStatus, rowCentral.centralAvailable], ['expired', 0]);
  assert.deepEqual(data.totals.soon, 0);
  const receiveBody = {
    id: rec.id, accepted: 2, damaged: 0, refused: 0, excess: 0, reason: '', key: 'exp-receive-001',
  };
  assert.equal((await f.api('north', 'receipts', receiveBody)).status, 409);
  let card = await p.read(f.api('office', 'production/stock/' + shipped));
  assert.equal(card.locations[0].blocked, true);
  assert.equal(card.locations[0].available, 0);

  // Включительно: день окончания срока ещё годен — «скоро», центр доступен, приёмка проходит.
  assert.equal((await putSettings({ warningDays: 3, minShelfDaysOnShip: 0, expiryDateInclusive: true })).status, 200);
  receipts = await p.read(f.api('north', 'receipts'));
  assert.equal(receipts.find((x: any) => x.batch === shipped).blocked, false);
  data = await stock();
  rowShipped = data.rows.find((r: any) => r.batchId === shipped);
  rowCentral = data.rows.find((r: any) => r.batchId === central);
  assert.deepEqual([rowShipped.expiryStatus, rowShipped.expiryDays, rowShipped.centralAvailable],
    ['soon', 0, 0]);
  assert.deepEqual([rowCentral.expiryStatus, rowCentral.expiryDays, rowCentral.centralAvailable],
    ['soon', 0, 2]);
  assert.deepEqual([data.totals.expired, data.totals.soon], [0, 2]);
  assert.deepEqual(await p.read(f.api('north', 'receipts', receiveBody)), { id: rec.id });
  data = await stock();
  rowShipped = data.rows.find((r: any) => r.batchId === shipped);
  assert.deepEqual([rowShipped.storeOnHand, rowShipped.storeAvailable], [2, 2]);
  card = await p.read(f.api('office', 'production/stock/' + shipped));
  assert.equal(card.locations[0].blocked, false);
  assert.equal(card.locations[0].available, 2);
});

test('Этап 3 · минимальный запас к отгрузке: расчёт и резерв учитывают настройку', async () => {
  const { sku450, sku1000 } = await skus();
  await orderReady(1, 4);
  const { rows: [dates] } = await f.pool.query(
    `select (${local} + 5)::text as plus1, (${local} + 6)::text as plus2`);
  // По умолчанию запас 0: партия со сроком на день позже доставки допустима.
  const batch = await p.produce(1, sku450, { planned: 2, output: 2, expiresOn: dates.plus1 });

  assert.equal((await putSettings({ warningDays: 3, minShelfDaysOnShip: 2, expiryDateInclusive: false })).status, 200);
  const preview = await f.api('office', 'production/preview', {
    orderId: 1, skuId: sku450, planned: 2, output: 2, expiresOn: dates.plus1,
  });
  assert.equal(preview.status, 409);
  assert.match((await preview.json()).error, /Срок готовой продукции/);

  let order = await p.read(f.api('office', 'production/order?orderId=1'));
  assert.equal(order.batches.find((b: any) => b.id === batch).available, 0);
  const reserve = (qty: number, key: string) => f.api('office', 'production/allocate', {
    orderId: 1, action: 'reserve', batchId: batch, qty, key,
  });
  const rejected = await reserve(1, 'exp-reserve-min-1');
  assert.equal(rejected.status, 409);
  assert.match((await rejected.json()).error, /срок партии на день доставки/);

  await f.pool.query('update pilot_batches set expires_on=$2 where id=$1', [batch, dates.plus2]);
  order = await p.read(f.api('office', 'production/order?orderId=1'));
  assert.equal(order.batches.find((b: any) => b.id === batch).available, 2);
  assert.equal((await reserve(1, 'exp-reserve-min-2')).status, 200);
  await orderReady(2, 2);
  const allowed = await p.produce(2, sku1000, { planned: 2, output: 2, expiresOn: dates.plus2 });
  assert.ok(Number.isInteger(allowed) && allowed > 0);
});

test('Этап 3 · уведомления о сроках и карантине: создание, дедупликация и изменения', async () => {
  const { sku450, sku1000 } = await skus();
  await orderReady(1, 2);
  const expired = await p.produce(1, sku450, { planned: 2, output: 2 });
  await orderReady(2, 2);
  const soon = await p.produce(2, sku1000, { planned: 2, output: 2 });
  await f.pool.query(`update pilot_batches set produced_on=${local}-2, expires_on=${local} where id=$1`, [expired]);
  await f.pool.query(`update pilot_batches set produced_on=${local}, expires_on=${local}+2 where id=$1`, [soon]);
  await p.read(f.api('office', 'production/stock/hold', {
    batchId: expired, qty: 1, reasonCode: 'spoilage', reason: 'Плесень на упаковке', key: 'exp-notify-hold-1',
  }));

  const first = await p.read(f.api('office', 'production/stock/notify', {}));
  assert.deepEqual(first.counts, { expired: 1, soon: 1, quarantine: 1 });
  assert.equal(first.notified, 3);
  assert.deepEqual(first.created.map((c: any) => c.key), ['expired', 'soon', 'quarantine']);
  const byKey = new Map(first.created.map((c: any) => [c.key, c]));
  assert.equal(byKey.get('expired').title, 'Просрочена готовая продукция: 1');
  assert.equal(byKey.get('expired').link, '/stock?tab=finished&status=expired');
  assert.equal(byKey.get('soon').title, 'Истекает срок готовой продукции: 1');
  assert.equal(byKey.get('soon').link, '/stock?tab=finished&status=soon');
  assert.equal(byKey.get('quarantine').title, 'Готовая продукция в карантине: 1');
  assert.equal(byKey.get('quarantine').link, '/stock?tab=finished&status=quarantine');
  for (const item of first.created) assert.ok(Number.isInteger(item.id) && item.id > 0);

  const { rows: rows1 } = await f.pool.query(
    `select id::int as id, kind, title, body, link from notifications order by id`);
  assert.equal(rows1.length, 3);
  assert.ok(rows1.every((r: any) => r.kind === 'expiry'));
  const expiredNotice = rows1.find((r: any) => r.id === byKey.get('expired').id);
  assert.match(expiredNotice.body, new RegExp('№' + expired + ' .* — годен до '));
  const soonNotice = rows1.find((r: any) => r.id === byKey.get('soon').id);
  assert.match(soonNotice.body, new RegExp('№' + soon + ' .* — годен до '));
  const quarantineNotice = rows1.find((r: any) => r.id === byKey.get('quarantine').id);
  assert.match(quarantineNotice.body, new RegExp('№' + expired + ' '));

  const second = await p.read(f.api('office', 'production/stock/notify', {}));
  assert.deepEqual(second.created, []);
  assert.equal(second.notified, 0);
  assert.deepEqual(second.counts, { expired: 1, soon: 1, quarantine: 1 });
  assert.equal((await f.pool.query('select count(*)::int as n from notifications')).rows[0].n, 3);

  // Меняем состояние: просроченных нет, «скоро» стала другая партия, карантин не изменился.
  await f.pool.query(`update pilot_batches set expires_on=${local}+1 where id=$1`, [expired]);
  await f.pool.query(`update pilot_batches set expires_on=${local}+10 where id=$1`, [soon]);
  const third = await p.read(f.api('office', 'production/stock/notify', {}));
  assert.deepEqual(third.created.map((c: any) => c.key), ['soon']);
  assert.equal(third.notified, 1);
  assert.deepEqual(third.counts, { expired: 0, soon: 1, quarantine: 1 });
  assert.notEqual(third.created[0].id, byKey.get('soon').id);
  const { rows: notices } = await f.pool.query(
    'select notice_key from pilot_expiry_notices order by notice_key');
  assert.deepEqual(notices.map((r: any) => r.notice_key), ['quarantine', 'soon']);
  assert.equal((await f.pool.query('select count(*)::int as n from notifications')).rows[0].n, 4);

  const list = await p.read(f.api('office', 'notifications'));
  assert.equal(list.items.filter((x: any) => x.kind === 'expiry').length, 4);
  assert.equal((await f.api('north', 'production/stock/notify', {})).status, 403);
});

test('Этап 3 · отчёт по срокам, движениям и потерям за период', async () => {
  const { sku450 } = await skus();
  await orderReady(1, 4);
  const batch = await p.produce(1, sku450, { planned: 4, output: 4 });
  await p.ship(1, batch, 2);
  const rec = (await p.read(f.api('north', 'receipts'))).find((x: any) => x.batch === batch);
  assert.ok(rec);
  await p.read(f.api('north', 'receipts', {
    id: rec.id, accepted: 2, damaged: 0, refused: 0, excess: 0, reason: '', key: 'exp-report-recv-1',
  }));
  await p.read(f.api('north', 'losses/hold', {
    allocationId: rec.id, qty: 1, reasonCode: 'spoilage', reason: 'Повреждена упаковка в магазине',
    key: 'exp-report-hold-store',
  }));
  await p.read(f.api('admin', 'losses/writeoff', {
    allocationId: rec.id, qty: 1, reasonCode: 'spoilage', reason: 'Утилизация в магазине',
    key: 'exp-report-wr-store',
  }));
  await p.read(f.api('office', 'production/stock/hold', {
    batchId: batch, qty: 1, reasonCode: 'spoilage', reason: 'Плесень на складе', key: 'exp-report-hold-cent',
  }));
  await p.read(f.api('admin', 'production/stock/writeoff', {
    batchId: batch, qty: 1, reasonCode: 'spoilage', reason: 'Утилизация на складе', key: 'exp-report-wr-cent',
  }));

  const { rows: [dates] } = await f.pool.query(`select
    (${local})::text as today,
    (${local} + 2)::text as plus2,
    (${local} - 1)::text as yesterday,
    (${local} - 30)::text as from30`);
  const report = await p.read(f.api('office',
    `production/stock/report?from=${dates.today}&to=${dates.today}`));
  assert.equal(report.from, dates.today);
  assert.equal(report.to, dates.today);
  assert.equal(report.today, dates.today);
  assert.equal(report.warningDays, 3);
  assert.deepEqual(report.settings, { warningDays: 3, minShelfDaysOnShip: 0, expiryDateInclusive: false });
  assert.deepEqual(report.summary, { expired: 0, soon: 0, quarantine: 0, movements: 8, losses: 2 });
  assert.deepEqual(report.expiring, []);
  assert.equal(report.movements.length, 1);
  const move = report.movements[0];
  assert.deepEqual({
    batchId: move.batchId, name: move.name, unit: move.unit, kind: move.kind,
    produced: move.produced, reserve: move.reserve, unreserve: move.unreserve,
    ship: move.ship, receive: move.receive, returnCenter: move.returnCenter,
    hold: move.hold, release: move.release, writeoff: move.writeoff,
    surplus: move.surplus, shortage: move.shortage,
  }, {
    batchId: batch, name: 'Салат с морковью', unit: 'г', kind: 'sku',
    produced: 4, reserve: 2, unreserve: 0, ship: 2, receive: 2, returnCenter: 0,
    hold: 2, release: 0, writeoff: 2, surplus: 0, shortage: 0,
  });
  for (const key of ['produced', 'reserve', 'unreserve', 'ship', 'receive', 'returnCenter',
    'hold', 'release', 'writeoff', 'surplus', 'shortage']) {
    assert.equal(typeof move[key], 'number', key);
  }
  assert.equal(report.losses.length, 2);
  const byReason = new Map(report.losses.map((l: any) => [l.reason, l]));
  const storeLoss: any = byReason.get('Утилизация в магазине');
  const centralLoss: any = byReason.get('Утилизация на складе');
  assert.ok(storeLoss && centralLoss);
  assert.deepEqual([storeLoss.batchId, storeLoss.name, storeLoss.unit, storeLoss.kind,
    storeLoss.reasonCode, storeLoss.qty, storeLoss.count],
  [batch, 'Салат с морковью', 'г', 'writeoff', 'spoilage', 1, 1]);
  assert.deepEqual([centralLoss.kind, centralLoss.qty, centralLoss.count], ['writeoff', 1, 1]);

  // Партия «скоро» попадает в список истекающих, остальные итоги пересчитываются.
  await f.pool.query('update pilot_batches set expires_on=$2 where id=$1', [batch, dates.plus2]);
  const withSoon = await p.read(f.api('office',
    `production/stock/report?from=${dates.today}&to=${dates.today}`));
  assert.deepEqual(withSoon.summary, { expired: 0, soon: 1, quarantine: 0, movements: 8, losses: 2 });
  assert.deepEqual(withSoon.expiring.map((r: any) => r.batchId), [batch]);
  assert.equal(withSoon.expiring[0].expiryStatus, 'soon');
  assert.equal(typeof withSoon.expiring[0].qty, 'number');

  // Даты по умолчанию: to — сегодня, from — за 30 дней.
  const fallback = await p.read(f.api('office', 'production/stock/report'));
  assert.equal(fallback.to, dates.today);
  assert.equal(fallback.from, dates.from30);
  assert.deepEqual(fallback.summary, { expired: 0, soon: 1, quarantine: 0, movements: 8, losses: 2 });

  for (const query of ['from=2026-02-30', 'to=bad', `from=${dates.today}&to=${dates.yesterday}`])
    assert.equal((await f.api('office', 'production/stock/report?' + query)).status, 400, query);
  assert.equal((await f.api('north', 'production/stock/report')).status, 403);
  assert.equal((await f.api('admin', 'production/stock/report')).status, 200);
});
