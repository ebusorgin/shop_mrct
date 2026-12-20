// Этап 2: журнал движений готовой продукции и операции центрального склада.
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

async function orderReady(orderId: number, qty: number) {
  await f.pool.query('update store_order_items set qty=$1 where order_id=$2', [qty, orderId]);
  await p.confirm(orderId);
}

const movements = (query = '', role: 'office' | 'admin' = 'office') =>
  p.read(f.api(role, 'production/movements' + (query ? '?' + query : '')));

test('В2 · журнал движений: выпуск, резерв, отгрузка, приёмка и разбор', async () => {
  const { sku450 } = await skus();
  await orderReady(1, 2);
  const batch = await p.produce(1, sku450, { planned: 2, output: 2 });
  await p.ship(1, batch, 2);
  const receipts = await p.read(f.api('north', 'receipts'));
  const rec = receipts.find((r: { batch: number }) => r.batch === batch);
  assert.ok(rec);
  const receiveKey = 'mov-life-receive-001';
  const receiveReason = 'Одна упаковка повреждена';
  assert.deepEqual(await p.read(f.api('north', 'receipts', {
    id: rec.id, accepted: 1, damaged: 1, refused: 0, excess: 0, reason: receiveReason, key: receiveKey,
  })), { id: rec.id });
  const resolveKey = 'mov-life-resolve-001';
  const resolveReason = 'Возврат повреждённой упаковки';
  assert.deepEqual(await p.read(f.api('admin', 'receipts/resolve', {
    id: rec.id, decision: 'returned', reason: resolveReason, key: resolveKey,
  })), { id: rec.id });

  const rows = await movements();
  assert.ok(Array.isArray(rows));
  const byKind = (kind: string) => rows.filter((r: { kind: string }) => r.kind === kind);
  for (const kind of ['produce', 'reserve', 'ship', 'receive', 'hold', 'return_center'])
    assert.equal(byKind(kind).length, 1, kind);
  const ids = rows.map((r: { id: number }) => r.id);
  assert.deepEqual(ids, [...ids].sort((a, b) => b - a), 'журнал отсортирован по id desc');
  assert.equal(rows[0].kind, 'return_center');

  const produce = byKind('produce')[0];
  assert.equal(produce.batchId, batch);
  assert.equal(produce.batchName, 'Салат с морковью');
  assert.equal(produce.batchKind, 'sku');
  assert.equal(produce.unit, 'г');
  assert.equal(produce.location, 'central');
  assert.equal(produce.qty, 2);
  assert.equal(produce.storeId, null);
  assert.equal(produce.store, null);
  assert.equal(produce.allocationId, null);
  assert.equal(produce.reasonCode, null);
  assert.equal(produce.reason, null);
  assert.equal(produce.actorLogin, 'pilot-office');
  assert.ok(typeof produce.actorName === 'string' && produce.actorName.length > 0);
  assert.ok(!Number.isNaN(Date.parse(produce.createdAt)));
  assert.deepEqual([produce.details.orderId, produce.details.skuId, produce.details.output,
    produce.details.waste, produce.details.semi], [1, sku450, 2, 0, null]);
  assert.ok(produce.details.productId > 0 && produce.details.cost > 0);

  const reserve = byKind('reserve')[0];
  assert.equal(reserve.batchId, batch);
  assert.equal(reserve.location, 'central');
  assert.equal(reserve.qty, 2);
  assert.equal(reserve.storeId, null);
  assert.ok(reserve.allocationId > 0);
  assert.equal(reserve.actorLogin, 'pilot-office');
  assert.equal(reserve.details.orderId, 1);
  assert.equal(typeof reserve.details.versionId, 'number');

  const ship = byKind('ship')[0];
  assert.equal(ship.batchId, batch);
  assert.equal(ship.location, 'transit');
  assert.equal(ship.qty, 2);
  assert.equal(ship.storeId, 901);
  assert.equal(ship.store, 'Учебный Север');
  assert.equal(ship.allocationId, reserve.allocationId);
  assert.equal(ship.reasonCode, null);
  assert.equal(ship.reason, null);
  assert.equal(ship.details.orderId, 1);
  assert.equal(ship.details.deliveryDate, f.date);
  assert.equal(typeof ship.details.docId, 'number');
  assert.equal(typeof ship.details.docNo, 'number');
  assert.equal(typeof ship.details.docYear, 'number');

  const receive = byKind('receive')[0];
  assert.equal(receive.batchId, batch);
  assert.equal(receive.location, 'store');
  assert.equal(receive.qty, 1);
  assert.equal(receive.storeId, 901);
  assert.equal(receive.allocationId, rec.id);
  assert.equal(receive.reasonCode, null);
  assert.equal(receive.reason, null);
  assert.equal(receive.commandKey, receiveKey);
  assert.equal(receive.actorLogin, 'pilot-north');
  assert.deepEqual(receive.details, { missing: 0, damaged: 1, refused: 0, excess: 0, reason: receiveReason });

  const hold = byKind('hold')[0];
  assert.equal(hold.batchId, batch);
  assert.equal(hold.location, 'store');
  assert.equal(hold.qty, 1);
  assert.equal(hold.storeId, 901);
  assert.equal(hold.allocationId, rec.id);
  assert.equal(hold.reasonCode, 'receipt');
  assert.equal(hold.reason, receiveReason);
  assert.equal(hold.commandKey, receiveKey);
  assert.deepEqual(hold.details, { damaged: 1, refused: 0, excess: 0 });

  const back = byKind('return_center')[0];
  assert.equal(back.batchId, batch);
  assert.equal(back.location, 'store');
  assert.equal(back.qty, 1);
  assert.equal(back.storeId, 901);
  assert.equal(back.allocationId, rec.id);
  assert.equal(back.reasonCode, 'receipt');
  assert.equal(back.reason, resolveReason);
  assert.equal(back.commandKey, resolveKey);
  assert.equal(back.actorLogin, 'pilot-admin');
  assert.deepEqual(back.details, { decision: 'returned', returned: 1, missing: 0 });

  // Фильтры журнала: партия, вид, склад, точка, название/номер, даты и лимит.
  assert.equal((await movements('batchId=' + batch)).length, rows.length);
  assert.deepEqual((await movements('batchId=' + batch + '&kind=receive')).map((r: any) => r.kind), ['receive']);
  assert.deepEqual((await movements('batchId=' + batch + '&location=store')).map((r: any) => r.kind),
    ['return_center', 'hold', 'receive']);
  assert.deepEqual((await movements('batchId=' + batch + '&location=central')).map((r: any) => r.kind),
    ['reserve', 'produce']);
  assert.deepEqual((await movements('batchId=' + batch + '&location=transit')).map((r: any) => r.kind),
    ['ship']);
  assert.deepEqual((await movements('storeId=901&location=store')).map((r: any) => r.kind),
    ['return_center', 'hold', 'receive']);
  assert.deepEqual(await movements('storeId=902'), []);
  assert.deepEqual((await movements('batchId=' + batch + '&kind=return_center&storeId=901'))
    .map((r: any) => r.id), [back.id]);

  const { rows: [day] } = await f.pool.query(`select
    (clock_timestamp() at time zone 'Europe/Belgrade')::date::text as today,
    ((clock_timestamp() at time zone 'Europe/Belgrade')::date + 1)::text as tomorrow`);
  assert.equal((await movements('from=' + day.today)).length, rows.length);
  assert.equal((await movements('to=' + day.today)).length, rows.length);
  assert.deepEqual(await movements('from=' + day.tomorrow), []);
  assert.deepEqual(await movements('to=2000-01-01'), []);
  assert.equal((await movements('q=' + encodeURIComponent('Салат'))).length, rows.length);
  assert.equal((await movements('q=' + batch)).length, rows.length);
  assert.deepEqual(await movements('q=' + encodeURIComponent('Нет такого')), []);
  assert.deepEqual(await movements('q=' + encodeURIComponent('%')), [], 'символ LIKE экранируется');
  assert.deepEqual(await movements('q=' + encodeURIComponent('_')), []);
  assert.equal((await movements('limit=2')).length, 2);
  assert.equal((await movements('limit=2'))[0].kind, 'return_center');
  assert.equal((await movements('limit=0')).length, 1);
  assert.equal((await movements('limit=9999')).length, rows.length);

  for (const query of ['kind=bad', 'location=moon', 'batchId=abc', 'batchId=0', 'batchId=-1',
    'storeId=0', 'storeId=abc', 'limit=abc', 'limit=1.5', 'from=2026-02-30', 'to=not-a-date',
    'from=2026-12-03&to=2026-12-02']) {
    assert.equal((await f.api('office', 'production/movements?' + query)).status, 400, query);
  }
  assert.equal((await f.api('north', 'production/movements')).status, 403);
  assert.equal((await f.api('admin', 'production/movements')).status, 200);

  // Карточка партии содержит последние движения в том же формате.
  const card = await p.read(f.api('office', 'production/stock/' + batch));
  assert.equal(card.batch.batchId, batch);
  assert.equal(card.movements.length, rows.length);
  assert.deepEqual(card.movements.map((r: any) => r.kind), rows.map((r: any) => r.kind));
  assert.equal(card.movements[0].kind, 'return_center');
  assert.equal(card.movements[0].batchId, batch);
});

test('В2 · карантин, снятие и списание центра: права, идемпотентность и границы', async () => {
  const { sku450, sku1000 } = await skus();
  await orderReady(1, 8);
  const batch = await p.produce(1, sku450, { planned: 8, output: 8 });

  // Магазинной роли центральные операции недоступны.
  for (const [path, body] of [
    ['production/stock/hold', { batchId: batch, qty: 1, reasonCode: 'spoilage', reason: 'Плесень на упаковке', key: 'mov-north-hold-1' }],
    ['production/stock/release', { batchId: batch, qty: 1, reasonCode: 'checked_ok', reason: 'Проверено', key: 'mov-north-rel-1' }],
    ['production/stock/writeoff', { batchId: batch, qty: 1, reasonCode: 'spoilage', reason: 'Утилизация', key: 'mov-north-wr-1' }],
  ] as const) {
    assert.equal((await f.api('north', path, body)).status, 403, path);
  }

  for (const extra of [{ qty: 0 }, { qty: -1 }, { qty: 'abc' }, { qty: 1.5 }, { qty: [1] }, { batchId: true },
    { key: 'ccount:1:1:shortage' }, { reason: 'Акт\0проверки' },
    { reasonCode: 'unknown' }, { reason: '' }, { reason: 'аб' }, { reason: 'a😀' }, { reason: 'я'.repeat(501) }]) {
    const res = await f.api('office', 'production/stock/hold', {
      batchId: batch, qty: 1, reasonCode: 'spoilage', reason: 'Плесень на упаковке',
      key: 'mov-hold-bad-0001', ...extra,
    });
    assert.equal(res.status, 400, JSON.stringify(extra));
  }
  assert.equal((await f.api('office', 'production/stock/hold', {
    batchId: 999999, qty: 1, reasonCode: 'spoilage', reason: 'Плесень на упаковке', key: 'mov-hold-nobatch-1',
  })).status, 404);
  assert.equal((await f.api('office', 'production/stock/hold', {
    batchId: batch, qty: 9, reasonCode: 'spoilage', reason: 'Плесень на упаковке', key: 'mov-hold-toobig-1',
  })).status, 409);

  const holdBody = { batchId: batch, qty: 3, reasonCode: 'spoilage', reason: 'Плесень на упаковке', key: 'mov-chold-0001' };
  const held = await p.read(f.api('office', 'production/stock/hold', holdBody));
  assert.equal(held.kind, 'hold');
  assert.equal(held.batchId, batch);
  assert.equal(held.qty, 3);
  assert.equal(held.reasonCode, 'spoilage');
  assert.equal(held.reason, 'Плесень на упаковке');
  assert.deepEqual([held.remaining, held.reserved, held.frozen, held.centralAvailable], [8, 0, 3, 5]);
  assert.ok(Number.isInteger(held.id) && held.id > 0);
  assert.deepEqual(await p.read(f.api('office', 'production/stock/hold', holdBody)), held);
  assert.equal((await f.api('office', 'production/stock/hold', { ...holdBody, qty: 2 })).status, 409);
  // Тот же ключ для другой операции — конфликт.
  assert.equal((await f.api('admin', 'production/stock/release', {
    batchId: batch, qty: 1, reasonCode: 'checked_ok', reason: 'Проверено', key: holdBody.key,
  })).status, 409);

  const stockRow = async (id: number, role: 'office' | 'admin' = 'office') =>
    (await p.read(f.api(role, 'production/stock'))).rows.find((r: { batchId: number }) => r.batchId === id);
  let row = await stockRow(batch);
  assert.deepEqual([row.remaining, row.reserved, row.centralFrozen, row.centralWrittenOff,
    row.centralAdjusted, row.centralAvailable], [8, 0, 3, 0, 0, 5]);
  for (const field of ['centralFrozen', 'centralWrittenOff', 'centralAdjusted'])
    assert.equal(typeof row[field], 'number', field);
  const quarantined = await p.read(f.api('office', 'production/stock?status=quarantine'));
  assert.deepEqual(quarantined.rows.map((r: any) => r.batchId), [batch]);
  assert.equal(quarantined.totals.quarantine, 1);

  assert.equal((await f.api('office', 'production/stock/release', {
    batchId: batch, qty: 1, reasonCode: 'checked_ok', reason: 'Проверено технологом', key: 'mov-crel-0001',
  })).status, 403);
  assert.equal((await f.api('office', 'production/stock/writeoff', {
    batchId: batch, qty: 1, reasonCode: 'spoilage', reason: 'Утилизация по акту', key: 'mov-cwr-0001',
  })).status, 403);
  assert.equal((await f.api('admin', 'production/stock/release', {
    batchId: batch, qty: 4, reasonCode: 'checked_ok', reason: 'Проверено технологом', key: 'mov-crel-too-1',
  })).status, 409);
  assert.equal((await f.api('admin', 'production/stock/release', {
    batchId: batch, qty: 1, reasonCode: 'spoilage', reason: 'Проверено технологом', key: 'mov-crel-bad-1',
  })).status, 400);

  const releaseBody = { batchId: batch, qty: 2, reasonCode: 'checked_ok', reason: 'Проверено технологом', key: 'mov-crel-0001' };
  const released = await p.read(f.api('admin', 'production/stock/release', releaseBody));
  assert.equal(released.kind, 'release');
  assert.deepEqual([released.remaining, released.reserved, released.frozen, released.centralAvailable], [8, 0, 1, 7]);
  assert.deepEqual(await p.read(f.api('admin', 'production/stock/release', releaseBody)), released);
  row = await stockRow(batch);
  assert.deepEqual([row.centralFrozen, row.centralAvailable], [1, 7]);

  assert.equal((await f.api('admin', 'production/stock/writeoff', {
    batchId: batch, qty: 2, reasonCode: 'spoilage', reason: 'Утилизация по акту', key: 'mov-cwr-too-1',
  })).status, 409);
  const writeBody = { batchId: batch, qty: 1, reasonCode: 'spoilage', reason: 'Утилизация по акту', key: 'mov-cwr-0001' };
  const written = await p.read(f.api('admin', 'production/stock/writeoff', writeBody));
  assert.equal(written.kind, 'writeoff');
  assert.deepEqual([written.remaining, written.reserved, written.frozen, written.centralAvailable], [7, 0, 0, 7]);
  assert.deepEqual(await p.read(f.api('admin', 'production/stock/writeoff', writeBody)), written);
  assert.equal((await f.api('admin', 'production/stock/writeoff', { ...writeBody, key: 'mov-cwr-0002' })).status, 409);
  row = await stockRow(batch);
  assert.deepEqual([row.remaining, row.centralFrozen, row.centralWrittenOff, row.centralAdjusted,
    row.centralAvailable], [7, 0, 1, 0, 7]);
  assert.equal((await p.read(f.api('office', 'production/stock?status=quarantine')))
    .rows.some((r: any) => r.batchId === batch), false);

  const journal = await movements('batchId=' + batch + '&location=central');
  assert.deepEqual(journal.slice(0, 3).map((r: any) => r.kind), ['writeoff', 'release', 'hold']);
  const holdMove = journal.find((r: any) => r.kind === 'hold');
  assert.equal(holdMove.qty, 3);
  assert.equal(holdMove.reasonCode, 'spoilage');
  assert.equal(holdMove.reason, 'Плесень на упаковке');
  assert.equal(holdMove.commandKey, holdBody.key);
  assert.equal(holdMove.allocationId, null);
  assert.equal(holdMove.storeId, null);
  assert.equal(holdMove.details.eventId, held.id);
  const relMove = journal.find((r: any) => r.kind === 'release');
  assert.equal(relMove.qty, 2);
  assert.equal(relMove.reasonCode, 'checked_ok');
  assert.equal(relMove.reason, 'Проверено технологом');
  assert.equal(relMove.commandKey, releaseBody.key);
  const writeMove = journal.find((r: any) => r.kind === 'writeoff');
  assert.equal(writeMove.qty, 1);
  assert.equal(writeMove.reasonCode, 'spoilage');
  assert.equal(writeMove.reason, 'Утилизация по акту');
  assert.equal(writeMove.commandKey, writeBody.key);
  assert.equal(writeMove.details.eventId, written.id);

  // Два параллельных карантина на весь свободный остаток разными ключами: один 200, второй 409.
  await orderReady(2, 8);
  const second = await p.produce(2, sku1000, { planned: 8, output: 8 });
  const parallelHold = (key: string) => f.api('office', 'production/stock/hold', {
    batchId: second, qty: 8, reasonCode: 'expiry', reason: 'Истёк срок годности', key,
  });
  const results = await Promise.all([parallelHold('mov-par-hold-1'), parallelHold('mov-par-hold-2')]);
  assert.deepEqual(results.map(r => r.status).sort(), [200, 409]);
  row = await stockRow(second);
  assert.deepEqual([row.remaining, row.centralFrozen, row.centralAvailable], [8, 8, 0]);
});

test('В2 · слепой пересчёт центра: снимок, проверки, недостача, излишек и устаревание', async () => {
  const { sku450, sku1000 } = await skus();

  // Пустой центральный склад не начинает пересчёт.
  const empty = await f.api('office', 'production/stock/counts', { key: 'mov-cnt-empty-0001' });
  assert.equal(empty.status, 409);

  await orderReady(1, 8);
  const a = await p.produce(1, sku450, { planned: 8, output: 8 });
  await orderReady(2, 8);
  const b = await p.produce(2, sku1000, { planned: 8, output: 8 });
  await p.ship(2, b, 2); // остаток центра по партии b становится 6

  const start1 = await p.read(f.api('office', 'production/stock/counts', { key: 'mov-cnt-start-0001' }));
  assert.equal(start1.status, 'counting');
  assert.ok(Number.isInteger(start1.id) && start1.id > 0);
  assert.deepEqual(start1.items.map((i: any) => i.batchId), [a, b]);
  for (const item of start1.items) {
    for (const field of ['expected', 'reserved', 'frozen', 'counted', 'delta'])
      assert.equal(field in item, false, field);
    assert.equal(typeof item.name, 'string');
    assert.equal(item.kind, 'sku');
    assert.equal(item.unit, 'г');
    assert.match(item.expiresOn, /^\d{4}-\d{2}-\d{2}$/);
  }

  const officeCounting = await p.read(f.api('office', 'production/stock/counts/' + start1.id));
  assert.equal(officeCounting.status, 'counting');
  for (const field of ['expected', 'reserved', 'frozen'])
    assert.equal(field in officeCounting.items[0], false, field);
  const adminCounting = await p.read(f.api('admin', 'production/stock/counts/' + start1.id));
  assert.deepEqual(adminCounting.items.map((i: any) => [i.batchId, i.expected, i.reserved, i.frozen]),
    [[a, 8, 0, 0], [b, 6, 0, 0]]);

  const listOffice = await p.read(f.api('office', 'production/stock/counts'));
  assert.deepEqual(listOffice.map((x: any) => x.id), [start1.id]);
  assert.equal('expected' in listOffice[0].items[0], false);
  const listAdmin = await p.read(f.api('admin', 'production/stock/counts'));
  assert.equal(listAdmin[0].items[0].expected, 8);
  assert.equal((await f.api('office', 'production/stock/counts/999999')).status, 404);
  assert.equal((await f.api('office', 'production/stock/counts/2147483648')).status, 404);
  assert.equal((await f.api('north', 'production/stock/counts')).status, 403);

  const submit = (id: number, key: string, items: unknown, role: 'office' | 'admin' = 'office') =>
    f.api(role, 'production/stock/counts/submit', { id, key, items });
  const validItems = [{ batchId: a, counted: 8 }, { batchId: b, counted: 6 }];
  for (const items of [
    [{ batchId: a, counted: 8 }],
    [{ batchId: a, counted: 8 }, { batchId: a, counted: 8 }],
    [{ batchId: a, counted: 8 }, { batchId: 999999, counted: 6 }],
    [{ batchId: a, counted: -1 }, { batchId: b, counted: 6 }],
    [{ batchId: a, counted: 1000000001 }, { batchId: b, counted: 6 }],
    [{ batchId: a, counted: 7.5 }, { batchId: b, counted: 6 }],
    [{ batchId: a, counted: 8 }, { batchId: b, counted: '6' }],
  ]) {
    assert.equal((await submit(start1.id, 'mov-cnt-bad-0001', items)).status, 400, JSON.stringify(items));
  }

  // Движение между началом и отправкой делает пересчёт устаревшим.
  await p.read(f.api('office', 'production/stock/hold', {
    batchId: a, qty: 1, reasonCode: 'spoilage', reason: 'Плесень при пересчёте', key: 'mov-cnt-hold-0001',
  }));
  const staleSubmit = await submit(start1.id, 'mov-cnt-submit-0001', validItems);
  assert.equal(staleSubmit.status, 409);
  assert.equal((await staleSubmit.json()).error,
    'Остатки изменились после начала пересчёта. Начните новый пересчёт');

  // Новый пересчёт отменяет предыдущий; отменённый не виден в списке и не отправляется.
  const start2 = await p.read(f.api('office', 'production/stock/counts', { key: 'mov-cnt-start-0002' }));
  assert.deepEqual(start2.items.map((i: any) => i.batchId), [a, b]);
  assert.deepEqual((await p.read(f.api('office', 'production/stock/counts'))).map((x: any) => x.id), [start2.id]);
  const cancelled = await p.read(f.api('office', 'production/stock/counts/' + start1.id));
  assert.equal(cancelled.status, 'cancelled');
  assert.equal((await submit(start1.id, 'mov-cnt-submit-0002', validItems)).status, 404);

  // a: 8 -> 5 (недостача 3 при карантине 1), b: 6 -> 7 (излишек 1).
  const submit2 = { id: start2.id, key: 'mov-cnt-submit-0003',
    items: [{ batchId: a, counted: 5 }, { batchId: b, counted: 7 }] };
  const sent = await p.read(f.api('office', 'production/stock/counts/submit', submit2));
  assert.deepEqual(sent, { id: start2.id, status: 'submitted' });
  assert.deepEqual(await p.read(f.api('office', 'production/stock/counts/submit', submit2)), sent);
  assert.equal((await submit(start2.id, 'mov-cnt-submit-0004', submit2.items)).status, 409);

  const officeSubmitted = await p.read(f.api('office', 'production/stock/counts/' + start2.id));
  assert.equal(officeSubmitted.status, 'submitted');
  for (const field of ['expected', 'reserved', 'frozen'])
    assert.equal(field in officeSubmitted.items[0], false, field);
  const adminSubmitted = await p.read(f.api('admin', 'production/stock/counts/' + start2.id));
  assert.deepEqual(adminSubmitted.items.map((i: any) => [i.expected, i.reserved, i.frozen, i.counted, i.delta]),
    [[8, 0, 1, 5, -3], [6, 0, 0, 7, 1]]);

  assert.equal((await f.api('north', 'production/stock/counts/approve', {
    id: start2.id, key: 'mov-cnt-appr-north', reason: 'Сверка склада',
  })).status, 403);
  assert.equal((await f.api('office', 'production/stock/counts/approve', {
    id: start2.id, key: 'mov-cnt-appr-office', reason: 'Сверка склада',
  })).status, 403);
  assert.equal((await f.api('admin', 'production/stock/counts/approve', {
    id: start2.id, key: 'mov-cnt-appr-bad', reason: '',
  })).status, 400);
  assert.equal((await f.api('admin', 'production/stock/counts/approve', {
    id: 999999, key: 'mov-cnt-appr-nob', reason: 'Нет пересчёта',
  })).status, 404);

  const approveBody = { id: start2.id, key: 'mov-cnt-approve-0001', reason: 'Сверка склада' };
  const approved = await p.read(f.api('admin', 'production/stock/counts/approve', approveBody));
  assert.equal(approved.status, 'approved');
  assert.equal(approved.id, start2.id);
  assert.equal(approved.adjustments.length, 2);
  const [adjA, adjB] = approved.adjustments;
  assert.deepEqual([adjA.batchId, adjA.kind, adjA.qty, adjA.delta], [a, 'shortage', 3, -3]);
  assert.ok(Number.isInteger(adjA.eventId));
  assert.deepEqual([adjB.batchId, adjB.kind, adjB.qty, adjB.delta], [b, 'surplus', 1, 1]);
  assert.ok(Number.isInteger(adjB.eventId));

  const stockAfter = await p.read(f.api('office', 'production/stock'));
  const rowA = stockAfter.rows.find((r: any) => r.batchId === a);
  const rowB = stockAfter.rows.find((r: any) => r.batchId === b);
  assert.deepEqual([rowA.remaining, rowA.reserved, rowA.centralFrozen, rowA.centralWrittenOff,
    rowA.centralAdjusted, rowA.centralAvailable], [5, 0, 1, 0, -3, 4]);
  assert.deepEqual([rowB.remaining, rowB.reserved, rowB.centralFrozen, rowB.centralWrittenOff,
    rowB.centralAdjusted, rowB.centralAvailable], [7, 0, 0, 0, 1, 7]);

  const shortMove = await movements('batchId=' + a + '&kind=shortage');
  assert.equal(shortMove.length, 1);
  assert.deepEqual([shortMove[0].batchId, shortMove[0].qty, shortMove[0].location,
    shortMove[0].reasonCode, shortMove[0].reason, shortMove[0].commandKey, shortMove[0].details],
  [a, 3, 'central', 'count', 'Сверка склада', `ccount:${start2.id}:${a}:shortage`, { countId: start2.id }]);
  const surplusMove = await movements('batchId=' + b + '&kind=surplus');
  assert.equal(surplusMove.length, 1);
  assert.deepEqual([surplusMove[0].batchId, surplusMove[0].qty, surplusMove[0].location,
    surplusMove[0].reasonCode, surplusMove[0].reason, surplusMove[0].commandKey, surplusMove[0].details],
  [b, 1, 'central', 'count', 'Сверка склада', `ccount:${start2.id}:${b}:surplus`, { countId: start2.id }]);
  const { rows: events } = await f.pool.query(`select batch_id, kind, qty::float8 as qty, reason_code,
      reason, command_key from pilot_central_events where command_key like 'ccount:%' order by id`);
  assert.deepEqual(events, [
    { batch_id: a, kind: 'shortage', qty: 3, reason_code: 'count', reason: 'Сверка склада',
      command_key: `ccount:${start2.id}:${a}:shortage` },
    { batch_id: b, kind: 'surplus', qty: 1, reason_code: 'count', reason: 'Сверка склада',
      command_key: `ccount:${start2.id}:${b}:surplus` },
  ]);

  // Повтор с тем же ключом возвращает сохранённый результат и не дублирует движения.
  assert.deepEqual(await p.read(f.api('admin', 'production/stock/counts/approve', approveBody)), approved);
  assert.equal((await f.api('admin', 'production/stock/counts/approve', {
    ...approveBody, key: 'mov-cnt-approve-0002',
  })).status, 409);
  assert.equal((await movements('batchId=' + a + '&kind=shortage')).length, 1);
  const officeApproved = await p.read(f.api('office', 'production/stock/counts/' + start2.id));
  assert.equal(officeApproved.status, 'approved');
  assert.deepEqual([officeApproved.items[0].expected, officeApproved.items[0].delta,
    officeApproved.items[0].counted], [8, -3, 5]);
  assert.equal(officeApproved.reason, 'Сверка склада');
  assert.equal(officeApproved.result.status, 'approved');

  // Нулевая разница подтверждается без корректировок.
  const start3 = await p.read(f.api('office', 'production/stock/counts', { key: 'mov-cnt-start-0003' }));
  await p.read(f.api('office', 'production/stock/counts/submit', {
    id: start3.id, key: 'mov-cnt-submit-0005',
    items: [{ batchId: a, counted: 5 }, { batchId: b, counted: 7 }],
  }));
  const zero = await p.read(f.api('admin', 'production/stock/counts/approve', {
    id: start3.id, key: 'mov-cnt-approve-0003', reason: 'Расхождений нет',
  }));
  assert.deepEqual(zero.adjustments, []);
  assert.equal(zero.status, 'approved');

  // Движение между отправкой и подтверждением блокирует устаревший пересчёт.
  const start4 = await p.read(f.api('office', 'production/stock/counts', { key: 'mov-cnt-start-0004' }));
  await p.read(f.api('office', 'production/stock/counts/submit', {
    id: start4.id, key: 'mov-cnt-submit-0006',
    items: [{ batchId: a, counted: 5 }, { batchId: b, counted: 7 }],
  }));
  await p.read(f.api('office', 'production/stock/hold', {
    batchId: b, qty: 1, reasonCode: 'breakage', reason: 'Бой при пересчёте', key: 'mov-cnt-hold-0002',
  }));
  const staleApprove = await f.api('admin', 'production/stock/counts/approve', {
    id: start4.id, key: 'mov-cnt-approve-0004', reason: 'Устаревший пересчёт',
  });
  assert.equal(staleApprove.status, 409);
  assert.equal((await staleApprove.json()).error, 'После начала пересчёта были движения. Пересчёт устарел');

  // Пересчёт не может уменьшить остаток ниже резерва или карантина.
  const start5 = await p.read(f.api('office', 'production/stock/counts', { key: 'mov-cnt-start-0005' }));
  await p.read(f.api('office', 'production/stock/counts/submit', {
    id: start5.id, key: 'mov-cnt-submit-0007',
    items: [{ batchId: a, counted: 0 }, { batchId: b, counted: 7 }],
  }));
  const below = await f.api('admin', 'production/stock/counts/approve', {
    id: start5.id, key: 'mov-cnt-approve-0005', reason: 'Ниже карантина',
  });
  assert.equal(below.status, 409);
  assert.equal((await below.json()).error, 'Пересчёт уменьшает остаток ниже резерва или карантина: Салат с морковью');
  const afterBelow = await p.read(f.api('office', 'production/stock'));
  assert.equal(afterBelow.rows.find((r: any) => r.batchId === a).remaining, 5);
  assert.equal(afterBelow.rows.find((r: any) => r.batchId === b).remaining, 7);

  // Подтверждение ещё не отправленного пересчёта запрещено.
  const start6 = await p.read(f.api('office', 'production/stock/counts', { key: 'mov-cnt-start-0006' }));
  const notSent = await f.api('admin', 'production/stock/counts/approve', {
    id: start6.id, key: 'mov-cnt-approve-0006', reason: 'Ещё не отправлен',
  });
  assert.equal(notSent.status, 409);
  assert.equal((await notSent.json()).error, 'Пересчёт ещё не отправлен');
  assert.equal((await f.api('north', 'production/stock/counts', { key: 'mov-cnt-north-0001' })).status, 403);
  assert.equal((await f.api('north', 'production/stock/counts/submit', {
    id: start6.id, key: 'mov-cnt-north-0002', items: [],
  })).status, 403);

  // Пересчёт не может превысить исходно выпущенное количество партии (ограничение qty).
  const start7 = await p.read(f.api('office', 'production/stock/counts', { key: 'mov-cnt-start-0007' }));
  await p.read(f.api('office', 'production/stock/counts/submit', {
    id: start7.id, key: 'mov-cnt-submit-0009',
    items: [{ batchId: a, counted: 9 }, { batchId: b, counted: 7 }],
  }));
  const overQty = await f.api('admin', 'production/stock/counts/approve', {
    id: start7.id, key: 'mov-cnt-approve-0007', reason: 'Сверх выпуска',
  });
  assert.equal(overQty.status, 409);
  assert.equal((await overQty.json()).error, 'Пересчёт превышает выпущенное количество: Салат с морковью');
  const afterOver = await p.read(f.api('office', 'production/stock'));
  assert.equal(afterOver.rows.find((r: any) => r.batchId === a).remaining, 5);
  assert.equal((await movements('batchId=' + a + '&kind=surplus')).length, 0);
});

test('В2 · параллельный старт пересчёта центра оставляет одну активную сессию', async () => {
  const { sku450 } = await skus();
  await orderReady(1, 4);
  await p.produce(1, sku450, { planned: 4, output: 4 });
  const [r1, r2] = await Promise.all([
    f.api('office', 'production/stock/counts', { key: 'mov-pcnt-0001' }),
    f.api('office', 'production/stock/counts', { key: 'mov-pcnt-0002' }),
  ]);
  assert.deepEqual([r1.status, r2.status], [200, 200]);
  const { rows: [counts] } = await f.pool.query(
    `select count(*) filter (where status='counting')::int as counting from pilot_central_counts`);
  assert.equal(counts.counting, 1);
});

test('В2 · возврат к исходному количеству не отменяет движения после начала пересчёта', async () => {
  const { sku450 } = await skus();
  await orderReady(1, 2);
  const batchId = await p.produce(1, sku450);
  const start = (key: string) => p.read(f.api('office', 'production/stock/counts', { key }));
  const submit = (id: number, key: string) => f.api('office', 'production/stock/counts/submit', {
    id, key, items: [{ batchId, counted: 1 }],
  });
  const first = await start('aba-count-1');
  const reservation = await p.read(f.api('office', 'production/allocate', {
    orderId: 1, batchId, action: 'reserve', qty: 1, key: 'aba-reserve',
  }));
  await p.read(f.api('office', 'production/allocate', {
    orderId: 1, allocationId: reservation.id, action: 'release', key: 'aba-unreserve',
  }));
  assert.equal((await submit(first.id, 'aba-submit-1')).status, 409);
  const second = await start('aba-count-2');
  await p.read(submit(second.id, 'aba-submit-2'));
  const act = { batchId, qty: 1, reason: 'Сверка упаковки', reasonCode: 'other' };
  await p.read(f.api('office', 'production/stock/hold', { ...act, key: 'aba-hold' }));
  await p.read(f.api('admin', 'production/stock/release', { ...act, key: 'aba-release' }));
  assert.equal((await f.api('admin', 'production/stock/counts/approve', {
    id: second.id, key: 'aba-approve', reason: 'Проверка после движения',
  })).status, 409);
  assert.equal((await movements('kind=shortage')).length, 0);
  assert.equal((await p.read(f.api('office', 'production/stock'))).rows[0].remaining, 2);
});

test('В2 · дробный пересчёт заготовки до границы карантина и обратно сохраняет точные движения', async () => {
  const { sku450 } = await skus();
  await orderReady(1, 2);
  const line = (await p.read(f.api('office', 'production/order?orderId=1'))).lines[0];
  const prepId = line.recipe.cards.find((c: { id: number }) => c.id !== line.nodeId).id;
  const batchId = await p.produce(1, sku450, { prepId, planned: 0.9, output: 0.9 });
  await p.read(f.api('office', 'production/stock/hold', {
    batchId, qty: 0.3, reasonCode: 'other', reason: 'Проверка заготовки', key: 'decimal-hold',
  }));
  for (const [counted, delta] of [[0.3, -0.6], [0.9, 0.6]]) {
    const { id } = await p.read(f.api('office', 'production/stock/counts', { key: 'decimal-start-' + counted }));
    await p.read(f.api('office', 'production/stock/counts/submit', {
      id, key: 'decimal-submit-' + id, items: [{ batchId, counted }],
    }));
    const preview = await p.read(f.api('admin', 'production/stock/counts/' + id));
    assert.equal(preview.items[0].delta, delta);
    const decide = () => p.read(f.api('admin', 'production/stock/counts/approve', {
      id, key: 'decimal-approve-' + id, reason: 'Сверка заготовки',
    }));
    const [a, b] = await Promise.all([decide(), decide()]);
    assert.deepEqual(a, b);
    assert.equal(a.adjustments[0].delta, delta);
    const { rows: [balance] } = await f.pool.query(`
      select remaining=$2::numeric and frozen=0.3 as exact from pilot_batches where id=$1`, [batchId, counted]);
    assert.equal(balance.exact, true);
  }
  const { rows } = await f.pool.query(`select m.kind,m.qty=0.6 and e.qty=0.6 as exact
    from pilot_batch_movements m join pilot_central_events e using(command_key)
    where m.reason_code='count' order by m.id`);
  assert.deepEqual(rows, [{ kind:'shortage', exact:true }, { kind:'surplus', exact:true }]);
});

test('В2 · ответ об остатке после карантина учитывает общий запрет и срок годности', async () => {
  const { sku450 } = await skus();
  await orderReady(1, 2);
  const batchId = await p.produce(1, sku450);
  const event = (action: string, key: string) => p.read(f.api('admin', 'production/stock/' + action, {
    batchId, qty: 1, reasonCode: 'other', reason: 'Проверка блокировки', key,
  }));
  await p.read(f.api('admin', 'production/allocate', {
    orderId: 1, batchId, action: 'hold', reason: 'Вся партия заблокирована', key: 'central-held',
  }));
  assert.equal((await event('hold', 'central-part')).centralAvailable, 0);
  assert.equal((await event('release', 'central-rel')).centralAvailable, 0);
  await f.pool.query('update pilot_batches set held=false,produced_on=current_date-2,expires_on=current_date-1 where id=$1', [batchId]);
  assert.equal((await event('hold', 'expired-hold')).centralAvailable, 0);
  assert.equal((await event('writeoff', 'expired-write')).centralAvailable, 0);
  const stock = (await p.read(f.api('office','production/stock'))).rows[0];
  assert.deepEqual([stock.remaining, stock.centralAvailable], [1, 0]);
});

test('В2 · журнал магазина: потери, пересчёт и разбор недостачи', async () => {
  const { sku450, sku1000 } = await skus();
  await orderReady(1, 8);
  const northBatch = await p.produce(1, sku450, { planned: 8, output: 8 });
  await p.ship(1, northBatch, 8);
  const northRec = (await p.read(f.api('north', 'receipts')))
    .find((r: { batch: number }) => r.batch === northBatch);
  assert.ok(northRec);
  const receiveKey = 'mov-store-receive-001';
  await p.read(f.api('north', 'receipts', {
    id: northRec.id, accepted: 8, damaged: 0, refused: 0, excess: 0, reason: '', key: receiveKey,
  }));

  const holdKey = 'mov-store-hold-001';
  const holdReason = 'Плесень на упаковке';
  await p.read(f.api('north', 'losses/hold', {
    allocationId: northRec.id, qty: 3, reasonCode: 'spoilage', reason: holdReason, key: holdKey,
  }));
  const writeKey = 'mov-store-wr-001';
  const writeReason = 'Утилизация по акту';
  await p.read(f.api('admin', 'losses/writeoff', {
    allocationId: northRec.id, qty: 1, reasonCode: 'spoilage', reason: writeReason, key: writeKey,
  }));
  const releaseKey = 'mov-store-rel-001';
  const releaseReason = 'Проверено технологом';
  await p.read(f.api('admin', 'losses/release', {
    allocationId: northRec.id, qty: 1, reasonCode: 'checked_ok', reason: releaseReason, key: releaseKey,
  }));

  // Слепой пересчёт магазина: 7 на складе, считаем 9 — излишек 2.
  const count = await p.read(f.api('north', 'losses/counts', { key: 'mov-store-count-001' }));
  assert.equal(count.items[0].allocationId, northRec.id);
  await p.read(f.api('north', 'losses/counts/submit', {
    id: count.id, key: 'mov-store-submit-001',
    items: [{ allocationId: northRec.id, counted: 9 }],
  }));
  const approved = await p.read(f.api('admin', 'losses/counts/approve', {
    id: count.id, key: 'mov-store-approve-001', reason: 'Пересчёт магазина',
  }));
  assert.deepEqual(approved.adjustments.map((x: any) => [x.kind, x.qty, x.delta]), [['surplus', 2, 2]]);

  const storeMoves = await movements('storeId=901&location=store');
  assert.deepEqual(storeMoves.map((r: any) => r.kind), ['surplus', 'release', 'writeoff', 'hold', 'receive']);
  for (const row of storeMoves) {
    assert.equal(row.batchId, northBatch);
    assert.equal(row.location, 'store');
    assert.equal(row.storeId, 901);
    assert.equal(row.store, 'Учебный Север');
    assert.equal(row.allocationId, northRec.id);
  }
  assert.deepEqual(storeMoves.map((r: any) => r.actorLogin),
    ['pilot-admin', 'pilot-admin', 'pilot-admin', 'pilot-north', 'pilot-north']);
  const surplus = storeMoves[0];
  assert.equal(surplus.qty, 2);
  assert.equal(surplus.reasonCode, 'count');
  assert.equal(surplus.reason, 'Пересчёт магазина');
  assert.equal(surplus.commandKey, `count:${count.id}:${northRec.id}:surplus`);
  assert.equal(surplus.details.countId, count.id);
  assert.equal(surplus.details.eventId, approved.adjustments[0].eventId);
  const release = storeMoves[1];
  assert.deepEqual([release.qty, release.reasonCode, release.reason, release.commandKey],
    [1, 'checked_ok', releaseReason, releaseKey]);
  assert.ok(Number.isInteger(release.details.eventId) && release.details.eventId > 0);
  const writeoff = storeMoves[2];
  assert.deepEqual([writeoff.qty, writeoff.reasonCode, writeoff.reason, writeoff.commandKey],
    [1, 'spoilage', writeReason, writeKey]);
  const hold = storeMoves[3];
  assert.deepEqual([hold.qty, hold.reasonCode, hold.reason, hold.commandKey],
    [3, 'spoilage', holdReason, holdKey]);
  const receive = storeMoves[4];
  assert.deepEqual([receive.qty, receive.reasonCode, receive.reason, receive.commandKey],
    [8, null, null, receiveKey]);
  assert.deepEqual(receive.details, { missing: 0, damaged: 0, refused: 0, excess: 0, reason: '' });
  assert.deepEqual((await movements('kind=surplus&storeId=901')).map((r: any) => r.id), [surplus.id]);
  assert.deepEqual(await movements('storeId=902&location=store'), []);

  // Решение о недостаче тоже попадает в журнал: приёмка 1 из 2, недостача 1.
  await orderReady(2, 2);
  const southBatch = await p.produce(2, sku1000, { planned: 2, output: 2 });
  await p.ship(2, southBatch, 2);
  const southRec = (await p.read(f.api('south', 'receipts')))
    .find((r: { batch: number }) => r.batch === southBatch);
  assert.ok(southRec);
  const southReceiveKey = 'mov-store-receive-002';
  const missingReason = 'Не хватает одной';
  await p.read(f.api('south', 'receipts', {
    id: southRec.id, accepted: 1, damaged: 0, refused: 0, excess: 0, reason: missingReason, key: southReceiveKey,
  }));
  const resolveKey = 'mov-store-resolve-002';
  const resolveReason = 'Проверено с водителем';
  await p.read(f.api('admin', 'receipts/resolve', {
    id: southRec.id, decision: 'shortage', reason: resolveReason, key: resolveKey,
  }));
  const southMoves = await movements('storeId=902&location=store');
  assert.deepEqual(southMoves.map((r: any) => r.kind), ['shortage', 'receive']);
  const shortage = southMoves[0];
  assert.deepEqual([shortage.batchId, shortage.qty, shortage.location, shortage.storeId,
    shortage.allocationId, shortage.reasonCode, shortage.reason, shortage.commandKey, shortage.details],
  [southBatch, 1, 'store', 902, southRec.id, 'receipt', resolveReason, resolveKey,
    { decision: 'shortage', missing: 1 }]);
  const southReceive = southMoves[1];
  assert.deepEqual([southReceive.batchId, southReceive.qty, southReceive.reasonCode,
    southReceive.reason, southReceive.commandKey, southReceive.details],
  [southBatch, 1, null, null, southReceiveKey,
    { missing: 1, damaged: 0, refused: 0, excess: 0, reason: missingReason }]);
  assert.deepEqual((await movements('kind=shortage&storeId=902')).map((r: any) => r.id), [shortage.id]);
});

test('В2 · резерв, выпуск и заготовки уважают карантин центра', async () => {
  const { sku450 } = await skus();
  await orderReady(1, 8);
  const batch = await p.produce(1, sku450, { planned: 8, output: 8 });
  await p.read(f.api('office', 'production/stock/hold', {
    batchId: batch, qty: 6, reasonCode: 'spoilage', reason: 'Плесень на упаковке', key: 'mov-frz-hold-0001',
  }));

  const reserve = (qty: number, key: string) => f.api('office', 'production/allocate', {
    orderId: 1, action: 'reserve', batchId: batch, qty, key,
  });
  const orderWithBatch = async () => {
    const plan = await p.read(f.api('office', 'production/order?orderId=1'));
    return plan.batches.find((b: { id: number }) => b.id === batch);
  };
  assert.equal((await orderWithBatch()).available, 2, 'карантин центра не считается доступным в заказе');
  assert.equal((await reserve(3, 'mov-frz-res-0001')).status, 409);
  assert.equal((await reserve(2, 'mov-frz-res-0002')).status, 200);
  assert.equal((await orderWithBatch()).available, 0, 'резерв и карантин вычитаются из доступного');
  const { rows: [alloc] } = await f.pool.query('select id from pilot_allocations where batch_id=$1', [batch]);
  assert.ok(alloc);
  assert.equal((await reserve(1, 'mov-frz-res-0003')).status, 409);
  let row = (await p.read(f.api('office', 'production/stock'))).rows.find((r: any) => r.batchId === batch);
  assert.deepEqual([row.remaining, row.reserved, row.centralFrozen, row.centralAvailable], [8, 2, 6, 0]);

  const released = await p.read(f.api('office', 'production/allocate', {
    orderId: 1, action: 'release', allocationId: alloc.id, key: 'mov-frz-rel-0001',
  }));
  assert.equal(released.state, 'released');
  row = (await p.read(f.api('office', 'production/stock'))).rows.find((r: any) => r.batchId === batch);
  assert.deepEqual([row.remaining, row.reserved, row.centralFrozen, row.centralAvailable], [8, 0, 6, 2]);
  const unreserve = await movements('batchId=' + batch + '&kind=unreserve');
  assert.equal(unreserve.length, 1);
  assert.equal(unreserve[0].qty, 2);
  assert.equal(unreserve[0].location, 'central');
  assert.equal(unreserve[0].allocationId, alloc.id);
  assert.equal(unreserve[0].commandKey, 'mov-frz-rel-0001');
  assert.deepEqual(unreserve[0].details, { orderId: 1 });

  // Заготовка (sku_id null) допускает дробное количество в карантине.
  const plan = await p.read(f.api('office', 'production/order?orderId=1'));
  const line = plan.lines[0];
  const prepCard = line.recipe.cards.find((card: { id: number }) => card.id !== line.nodeId);
  assert.ok(prepCard, 'в техкарте есть заготовка');
  const prep = await p.produce(1, line.packagingId, { prepId: prepCard.id, planned: 1000, output: 1000 });
  const prepHold = await p.read(f.api('office', 'production/stock/hold', {
    batchId: prep, qty: 0.5, reasonCode: 'other', reason: 'Проверка дробного количества', key: 'mov-frz-prep-0001',
  }));
  assert.equal(prepHold.qty, 0.5);
  assert.deepEqual([prepHold.remaining, prepHold.reserved, prepHold.frozen, prepHold.centralAvailable],
    [1000, 0, 0.5, 999.5]);

  // Расчёт видит свободную заготовку за вычетом карантина, а покрытие заказа — без карантина.
  const previewInput = { orderId: 1, skuId: line.packagingId, planned: 1, output: 1,
    usePrep: [prepCard.id], expiresOn: f.later };
  const preview = await p.read(f.api('office', 'production/preview', previewInput));
  const prepLine = preview.preps.find((x: { id: number }) => x.id === prepCard.id);
  assert.ok(prepLine);
  assert.equal(prepLine.available, 999.5);
  assert.equal(prepLine.enough, true);
  assert.ok(prepLine.takes.every((t: { qty: number }) => t.qty <= 999.5));
  const taken = prepLine.takes.reduce((s: number, t: { qty: number }) => s + t.qty, 0);
  assert.ok(taken > 0);

  // Выпуск с заготовкой пишет движение consume_prep по партии заготовки.
  const made = await p.produce(1, line.packagingId, {
    planned: 1, output: 1, usePrep: [prepCard.id],
  });
  const consumed = await movements('batchId=' + prep + '&kind=consume_prep');
  assert.equal(consumed.length, 1);
  assert.equal(consumed[0].batchId, prep);
  assert.equal(consumed[0].qty, taken);
  assert.equal(consumed[0].location, 'central');
  assert.equal(consumed[0].reasonCode, null);
  assert.equal(consumed[0].reason, null);
  assert.deepEqual(consumed[0].details, { orderId: 1, producedBatchId: made, prepId: prepCard.id });
  row = (await p.read(f.api('office', 'production/stock'))).rows.find((r: any) => r.batchId === prep);
  assert.deepEqual([row.remaining, row.centralFrozen, row.centralAvailable], [1000 - taken, 0.5, 999.5 - taken]);
  const producedMove = await movements('batchId=' + made + '&kind=produce');
  assert.equal(producedMove.length, 1);
  assert.equal(producedMove[0].qty, 1);
  assert.equal(producedMove[0].details.orderId, 1);

  // Глобальный карантин партии (held) тоже пишет движения hold/release с пометкой global.
  const globalHold = { orderId: 1, action: 'hold', batchId: batch, reason: 'Глобальный карантин партии', key: 'mov-frz-glo-0001' };
  const heldGlobal = await p.read(f.api('admin', 'production/allocate', globalHold));
  assert.deepEqual([heldGlobal.batchId, heldGlobal.held], [batch, true]);
  const globalRelease = { ...globalHold, action: 'releaseHold', key: 'mov-frz-glo-0002' };
  const releasedGlobal = await p.read(f.api('admin', 'production/allocate', globalRelease));
  assert.deepEqual([releasedGlobal.batchId, releasedGlobal.held], [batch, false]);
  const centralMoves = await movements('batchId=' + batch + '&location=central');
  const globalHoldMove = centralMoves.find((r: any) => r.commandKey === globalHold.key);
  assert.ok(globalHoldMove);
  assert.deepEqual([globalHoldMove.kind, globalHoldMove.qty, globalHoldMove.reasonCode, globalHoldMove.reason,
    globalHoldMove.details.global, globalHoldMove.details.orderId],
  ['hold', 8, 'other', 'Глобальный карантин партии', true, 1]);
  assert.equal(typeof globalHoldMove.details.versionId, 'number');
  const globalReleaseMove = centralMoves.find((r: any) => r.commandKey === globalRelease.key);
  assert.ok(globalReleaseMove);
  assert.deepEqual([globalReleaseMove.kind, globalReleaseMove.qty, globalReleaseMove.reasonCode,
    globalReleaseMove.details.global], ['release', 8, 'other', true]);
});

test('В2 · отзыв серии и снятие отзыва пишут карантин в журнал движений', async () => {
  const { sku450 } = await skus();
  await orderReady(1, 2);
  const batch = await p.produce(1, sku450, { planned: 2, output: 2 });
  const lot = Number((await f.pool.query(
    `select l.id from stock_lots l join waybill_items i on i.id=l.waybill_item_id
     where l.supplier_batch='C-01' and i.waybill_id is not null limit 1`)).rows[0].id);
  const recall = await p.read(f.api('admin', 'losses/recall', {
    seriesLotId: lot, reason: 'Отзыв поставщика', key: 'mov-recall-0001',
  }));
  const held = await movements('batchId=' + batch + '&kind=hold');
  assert.equal(held.length, 1);
  assert.equal(held[0].location, 'central');
  assert.equal(held[0].qty, 2);
  assert.equal(held[0].reasonCode, 'recall');
  assert.equal(held[0].reason, 'Отзыв поставщика');
  assert.equal(held[0].details.recallId, recall.id);
  await p.read(f.api('admin', 'losses/recall/release', {
    id: recall.id, reason: 'Проверка поставщика пройдена', key: 'mov-recall-rel-0001',
  }));
  const released = await movements('batchId=' + batch + '&kind=release');
  assert.equal(released.length, 1);
  assert.equal(released[0].location, 'central');
  assert.equal(released[0].qty, 2);
  assert.equal(released[0].reasonCode, 'recall');
  assert.equal(released[0].reason, 'Проверка поставщика пройдена');
  assert.equal(released[0].details.recallId, recall.id);
});
