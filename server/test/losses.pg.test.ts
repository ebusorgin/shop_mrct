import { test } from 'node:test';
import assert from 'node:assert/strict';
import { accountingFixture } from './helpers/accounting';
import { productionScenario } from './helpers/production';

const f = accountingFixture();
const p = productionScenario(f);
let serial = 0;

interface Shipped { allocationId: number; batchId: number; sku: number }

async function shipment(role: 'north' | 'south', orderId: number, qty: number): Promise<Shipped> {
  const sku = (await f.pool.query(
    `select s.id from product_skus s join store_order_items i on i.packaging_id=s.id where i.order_id=$1`,
    [orderId])).rows[0].id as number;
  await f.pool.query('update store_order_items set qty=$1 where order_id=$2', [qty, orderId]);
  await p.confirm(orderId);
  const batchId = await p.produce(orderId, sku, { planned: qty, output: qty });
  await p.ship(orderId, batchId, qty);
  const rows = await p.read(f.api(role, 'receipts'));
  const row = rows.find((r: { batch: number }) => r.batch === batchId);
  assert.ok(row, 'строка приёмки после отгрузки');
  const received = await f.api(role, 'receipts', {
    id: row.id, accepted: qty, damaged: 0, refused: 0, excess: 0, reason: '',
    key: 'receive-losses-' + (++serial).toString().padStart(3, '0'),
  });
  assert.equal(received.status, 200, JSON.stringify(await received.clone().json()));
  return { allocationId: row.id, batchId, sku };
}

async function stockRow(role: 'north' | 'south' | 'office' | 'admin', allocationId: number) {
  const rows = await p.read(f.api(role, 'losses'));
  return rows.find((r: { allocationId: number }) => r.allocationId === allocationId);
}

test('В3 · карантин, списание, снятие и возврат имеют отдельные основания и не удваиваются', async () => {
  const s = await shipment('north', 1, 8);
  let row = await stockRow('north', s.allocationId);
  assert.deepEqual([row.accepted, row.onHand, row.frozen, row.available], [8, 8, 0, 8]);

  for (const bad of [
    { qty: 0 }, { qty: 1.5 },
    { qty: 3, reasonCode: 'unknown' }, { qty: 3, reason: '' }, { qty: 3, reason: 'аб' },
  ]) {
    const res = await f.api('north', 'losses/hold', {
      allocationId: s.allocationId, reasonCode: 'spoilage', reason: 'Плесень на упаковке',
      key: 'bad-hold-0001', ...bad,
    });
    assert.equal(res.status, 400);
  }
  assert.equal((await f.api('north', 'losses/hold', {
    allocationId: s.allocationId, qty: 9, reasonCode: 'spoilage', reason: 'Плесень на упаковке', key: 'bad-hold-0002',
  })).status, 409);
  assert.equal((await f.api('south', 'losses/hold', {
    allocationId: s.allocationId, qty: 1, reasonCode: 'spoilage', reason: 'Чужая точка', key: 'foreign-0001',
  })).status, 404);

  const holdKey = 'hold-0001';
  const hold = { allocationId: s.allocationId, qty: 3, reasonCode: 'spoilage', reason: 'Плесень на упаковке', key: holdKey };
  const first = await p.read(f.api('north', 'losses/hold', hold));
  const again = await p.read(f.api('north', 'losses/hold', hold));
  assert.deepEqual(again, first);
  assert.equal((await f.api('north', 'losses/hold', { ...hold, qty: 2 })).status, 409);
  assert.equal((await f.api('north', 'losses/hold', { ...hold, qty: 6, key: 'hold-0002' })).status, 409);
  row = await stockRow('north', s.allocationId);
  assert.deepEqual([row.onHand, row.frozen, row.available], [8, 3, 5]);

  assert.equal((await f.api('north', 'losses/writeoff', {
    allocationId: s.allocationId, qty: 2, reasonCode: 'spoilage', reason: 'Утилизация', key: 'write-0001',
  })).status, 403);
  assert.equal((await f.api('office', 'losses/release', {
    allocationId: s.allocationId, qty: 1, reasonCode: 'checked_ok', reason: 'Проверено', key: 'release-0001',
  })).status, 403);
  assert.equal((await f.api('admin', 'losses/writeoff', {
    allocationId: s.allocationId, qty: 2, reasonCode: 'spoilage', reason: '', key: 'write-0001',
  })).status, 400);

  const write = { allocationId: s.allocationId, qty: 2, reasonCode: 'spoilage', reason: 'Утилизация по акту', key: 'write-0001' };
  const w1 = await p.read(f.api('admin', 'losses/writeoff', write));
  const w2 = await p.read(f.api('admin', 'losses/writeoff', write));
  assert.deepEqual(w2, w1);
  assert.equal((await f.api('admin', 'losses/writeoff', { ...write, key: 'write-0002' })).status, 409);
  row = await stockRow('north', s.allocationId);
  assert.deepEqual([row.accepted, row.onHand, row.frozen, row.available], [8, 6, 1, 5]);

  const release = { allocationId: s.allocationId, qty: 1, reasonCode: 'checked_ok', reason: 'Проверил технолог', key: 'release-0001' };
  await p.read(f.api('admin', 'losses/release', release));
  await p.read(f.api('admin', 'losses/release', release));
  assert.equal((await f.api('admin', 'losses/release', { ...release, key: 'release-0002' })).status, 409);
  row = await stockRow('north', s.allocationId);
  assert.deepEqual([row.onHand, row.frozen, row.available], [6, 0, 6]);

  await p.read(f.api('north', 'losses/hold', {
    allocationId: s.allocationId, qty: 2, reasonCode: 'breakage', reason: 'Разбились банки', key: 'hold-0003',
  }));
  const back = { allocationId: s.allocationId, qty: 2, reasonCode: 'breakage', reason: 'Возврат в центр', key: 'return-0001' };
  await p.read(f.api('admin', 'losses/return', back));
  await p.read(f.api('admin', 'losses/return', back));
  row = await stockRow('north', s.allocationId);
  assert.deepEqual([row.onHand, row.frozen, row.available, row.returnedCenter], [4, 0, 4, 2]);

  const history = await p.read(f.api('north', 'losses/events?allocationId=' + s.allocationId));
  assert.deepEqual(history.map((e: { kind: string }) => e.kind),
    ['return_center', 'hold', 'release', 'writeoff', 'hold']);
  assert.equal(history[0].reasonCode, 'breakage');
  assert.equal(history[4].reasonCode, 'spoilage');
});

test('В3 · параллельные удержания двух ключей не замораживают лишнее', async () => {
  const s = await shipment('north', 1, 2);
  const hold = (key: string) => f.api('north', 'losses/hold', {
    allocationId: s.allocationId, qty: 2, reasonCode: 'expiry', reason: 'Истёк срок годности', key,
  });
  const results = await Promise.all([hold('parallel-0001'), hold('parallel-0002')]);
  assert.deepEqual(results.map(r => r.status).sort(), [200, 409]);
  const row = await stockRow('north', s.allocationId);
  assert.deepEqual([row.onHand, row.frozen, row.available], [2, 2, 0]);
});

test('В3 · отзыв серии замораживает партии обеих точек и снимается отдельным основанием', async () => {
  const north = await shipment('north', 1, 2);
  const south = await shipment('south', 2, 2);
  let n = await stockRow('north', north.allocationId);
  let s = await stockRow('south', south.allocationId);
  assert.deepEqual([n.available, s.available], [2, 2]);

  const lot = Number((await f.pool.query(
    `select l.id from stock_lots l join waybill_items i on i.id=l.waybill_item_id
     where l.supplier_batch='C-01' and i.waybill_id is not null limit 1`)).rows[0].id);
  const recall = { seriesLotId: lot, reason: 'Отзыв поставщика C-01', key: 'recall-0001' };
  assert.equal((await f.api('office', 'losses/recall', recall)).status, 403);
  assert.equal((await f.api('north', 'losses/recall', recall)).status, 403);

  const first = await p.read(f.api('admin', 'losses/recall', recall));
  assert.ok(first.newlyHeldBatches.includes(north.batchId));
  assert.ok(first.newlyHeldBatches.includes(south.batchId));
  assert.ok(first.newlyHeldLots.includes(lot));
  const second = await p.read(f.api('admin', 'losses/recall', recall));
  assert.deepEqual(second, first);
  assert.equal((await f.api('admin', 'losses/recall', { ...recall, reason: 'Другой текст' })).status, 409);

  const held = (await f.pool.query('select id,held from pilot_batches where id=any($1)', [[north.batchId, south.batchId]])).rows;
  assert.equal(held.every(r => r.held), true);
  assert.equal((await f.pool.query('select held from stock_lots where id=$1', [lot])).rows[0].held, true);
  n = await stockRow('north', north.allocationId);
  s = await stockRow('south', south.allocationId);
  assert.deepEqual([n.onHand, n.available, n.blocked], [2, 0, true]);
  assert.deepEqual([s.onHand, s.available, s.blocked], [2, 0, true]);
  assert.equal((await f.api('north', 'losses/recalls')).status, 403);
  assert.equal((await p.read(f.api('office', 'losses/recalls'))).length, 1);

  const release = { id: first.id, reason: 'Проверка поставщика пройдена', key: 'recall-rel-0001' };
  const undone = await p.read(f.api('admin', 'losses/recall/release', release));
  assert.equal(undone.released, true);
  const repeat = await p.read(f.api('admin', 'losses/recall/release', release));
  assert.deepEqual(repeat, undone);
  assert.equal((await f.api('admin', 'losses/recall/release', { ...release, key: 'recall-rel-0002' })).status, 409);
  assert.equal((await f.pool.query('select held from pilot_batches where id=any($1)', [[north.batchId, south.batchId]])).rows
    .every(r => !r.held), true);
  n = await stockRow('north', north.allocationId);
  s = await stockRow('south', south.allocationId);
  assert.deepEqual([n.available, s.available], [2, 2]);
});

test('В3 · слепой пересчёт скрывает ожидаемое, исправляет остаток один раз и не затирает движения', async () => {
  const s = await shipment('north', 1, 8);
  const start = await p.read(f.api('north', 'losses/counts', { key: 'count-0001' }));
  assert.equal(start.status, 'counting');
  assert.equal(start.items.length, 1);
  assert.equal('expected' in start.items[0], false);
  assert.equal('frozen' in start.items[0], false);

  const own = await p.read(f.api('north', 'losses/counts/' + start.id));
  assert.equal('expected' in own.items[0], false);
  const office = await p.read(f.api('office', 'losses/counts/' + start.id));
  assert.equal(office.items[0].expected, 8);
  assert.equal((await f.api('south', 'losses/counts/' + start.id)).status, 404);
  assert.equal((await f.api('office', 'losses/counts', { key: 'count-office1' })).status, 403);

  assert.equal((await f.api('north', 'losses/counts/submit', {
    id: start.id, key: 'submit-0001', items: [{ allocationId: s.allocationId, counted: 7 }, { allocationId: 999, counted: 0 }],
  })).status, 400);
  const submit = { id: start.id, key: 'submit-0001', items: [{ allocationId: s.allocationId, counted: 7 }] };
  const sent = await p.read(f.api('north', 'losses/counts/submit', submit));
  assert.deepEqual(sent, { id: start.id, status: 'submitted' });
  assert.deepEqual(await p.read(f.api('north', 'losses/counts/submit', submit)), sent);
  assert.equal((await f.api('north', 'losses/counts/submit', { ...submit, key: 'submit-0002' })).status, 409);

  let row = await stockRow('north', s.allocationId);
  assert.deepEqual([row.onHand, row.available], [8, 8]);
  assert.equal((await f.api('north', 'losses/counts/approve', { id: start.id, key: 'approve-0001', reason: 'Сверено' })).status, 403);
  assert.equal((await f.api('office', 'losses/counts/approve', { id: start.id, key: 'approve-0001', reason: 'Сверено' })).status, 403);
  assert.equal((await f.api('admin', 'losses/counts/approve', { id: start.id, key: 'approve-0001', reason: '' })).status, 400);

  const approve = { id: start.id, key: 'approve-0001', reason: 'Недостача при пересчёте' };
  const done = await p.read(f.api('admin', 'losses/counts/approve', approve));
  assert.equal(done.status, 'approved');
  assert.deepEqual(done.adjustments.map((a: { kind: string; qty: number }) => [a.kind, a.qty]), [['shortage', 1]]);
  assert.deepEqual(await p.read(f.api('admin', 'losses/counts/approve', approve)), done);
  assert.equal((await f.api('admin', 'losses/counts/approve', { ...approve, key: 'approve-0002' })).status, 409);
  row = await stockRow('north', s.allocationId);
  assert.deepEqual([row.onHand, row.available], [7, 7]);
  const events = await p.read(f.api('north', 'losses/events?allocationId=' + s.allocationId));
  assert.equal(events.filter((e: { kind: string }) => e.kind === 'shortage').length, 1);

  // Движение после начала пересчёта делает его устаревшим ещё до отправки.
  const stale = await p.read(f.api('north', 'losses/counts', { key: 'count-0002' }));
  await p.read(f.api('north', 'losses/hold', {
    allocationId: s.allocationId, qty: 1, reasonCode: 'breakage', reason: 'Бой при пересчёте', key: 'hold-count-0003',
  }));
  assert.equal((await f.api('north', 'losses/counts/submit', {
    id: stale.id, key: 'submit-0003', items: [{ allocationId: s.allocationId, counted: 7 }],
  })).status, 409);

  // Излишек по новому пересчёту: 7 физически + 1 в карантине, считаем 9.
  const fresh = await p.read(f.api('north', 'losses/counts', { key: 'count-0003' }));
  assert.equal((await p.read(f.api('office', 'losses/counts/' + stale.id))).status, 'cancelled');
  await p.read(f.api('north', 'losses/counts/submit', {
    id: fresh.id, key: 'submit-0004', items: [{ allocationId: s.allocationId, counted: 9 }],
  }));
  const plus = await p.read(f.api('admin', 'losses/counts/approve', {
    id: fresh.id, key: 'approve-0004', reason: 'Найдены лишние упаковки',
  }));
  assert.deepEqual(plus.adjustments.map((a: { kind: string; qty: number }) => [a.kind, a.qty]), [['surplus', 2]]);
  row = await stockRow('north', s.allocationId);
  assert.deepEqual([row.onHand, row.frozen, row.available], [9, 1, 8]);

  // Движение между отправкой и подтверждением блокирует устаревший пересчёт.
  const pending = await p.read(f.api('north', 'losses/counts', { key: 'count-0004' }));
  await p.read(f.api('north', 'losses/counts/submit', {
    id: pending.id, key: 'submit-0005', items: [{ allocationId: s.allocationId, counted: 8 }],
  }));
  await p.read(f.api('admin', 'losses/writeoff', {
    allocationId: s.allocationId, qty: 1, reasonCode: 'breakage', reason: 'Списание боя', key: 'write-count-0005',
  }));
  assert.equal((await f.api('admin', 'losses/counts/approve', {
    id: pending.id, key: 'approve-0005', reason: 'Устаревший пересчёт',
  })).status, 409);
  row = await stockRow('north', s.allocationId);
  assert.deepEqual([row.onHand, row.frozen, row.available], [8, 0, 8]);
  const afterStale = await p.read(f.api('north', 'losses/events?allocationId=' + s.allocationId));
  assert.equal(afterStale.some((e: { command_key?: string; reason?: string }) => e.reason === 'Устаревший пересчёт'), false);

  // Пересчёт не может уменьшить остаток ниже карантина.
  await p.read(f.api('north', 'losses/hold', {
    allocationId: s.allocationId, qty: 5, reasonCode: 'spoilage', reason: 'Карантин перед пересчётом', key: 'hold-count-0006',
  }));
  const below = await p.read(f.api('north', 'losses/counts', { key: 'count-0006' }));
  await p.read(f.api('north', 'losses/counts/submit', {
    id: below.id, key: 'submit-0007', items: [{ allocationId: s.allocationId, counted: 4 }],
  }));
  assert.equal((await f.api('admin', 'losses/counts/approve', {
    id: below.id, key: 'approve-0007', reason: 'Ниже карантина',
  })).status, 409);
  row = await stockRow('north', s.allocationId);
  assert.deepEqual([row.onHand, row.frozen], [8, 5]);

  const count5 = await p.read(f.api('north', 'losses/counts', { key: 'count-0007' }));
  await p.read(f.api('north', 'losses/counts/submit', {
    id: count5.id, key: 'submit-0008', items: [{ allocationId: s.allocationId, counted: 8 }],
  }));
  const zero = await p.read(f.api('admin', 'losses/counts/approve', {
    id: count5.id, key: 'approve-0008', reason: 'Расхождений нет',
  }));
  assert.deepEqual(zero.adjustments, []);
});
