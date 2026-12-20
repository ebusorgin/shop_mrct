import assert from 'node:assert/strict';
import { test } from 'node:test';
import { accountingFixture } from './helpers/accounting';

const f = accountingFixture();
let serial = 0;
const key = () => 'dispatch-review-' + ++serial;
async function result(request: Promise<Response>, status = 200) {
  const response = await request;
  const body = await response.json();
  assert.equal(response.status, status, JSON.stringify(body).slice(0, 250));
  return body;
}
const order = (id: number) => result(f.api('office', 'production/order?orderId=' + id));
const action = (orderId: number, route: string, data: object) => result(f.api('office', 'production/' + route, {
  orderId, key: key(), ...data,
}));

async function confirm(orderId = 1) {
  await action(orderId, 'confirm', { version: (await order(orderId)).version });
}

async function loadCargo(orderId = 1) {
  const input = { skuId: 1, planned: 2, output: 2, expiresOn: f.later };
  const { version } = await action(orderId, 'preview', input);
  const { batchId } = await action(orderId, 'produce', { ...input, version });
  const { id } = await action(orderId, 'allocate', { batchId, qty: 2, action: 'reserve' });
  for (const step of ['pick', 'load']) await action(orderId, 'allocate', { allocationId: id, action: step });
  return { orderId, version: (await order(orderId)).cargoVersion };
}

async function ship(orderId = 1) {
  return action(orderId, 'ship', await loadCargo(orderId));
}

test('R12 · смена режима даёт конфликт без списания, 404 остаётся для отсутствующего заказа', async () => {
  const path = 'orders/delivery-writeoff';
  const preview = (storeId: number) => f.api('office', path + '/preview?date=' + f.date + '&storeId=' + storeId);
  const { version } = await result(preview(901));
  const balances = await f.balances();
  await confirm();
  const conflict = await result(f.api('office', path, { date: f.date, storeId: 901, version }, 'POST', key()), 409);
  assert.equal(conflict.details.production, true);
  assert.match(conflict.error, /Выпуск и отгрузка/);
  assert.equal((await result(preview(901), 409)).details.production, true);
  await result(preview(9999), 404);
  assert.deepEqual(await f.balances(), balances);
  assert.equal((await f.pool.query('select 1 from store_delivery_writeoffs')).rowCount, 0);
  assert.equal((await f.pool.query('select 1 from pilot_writeoff_commands')).rowCount, 0);
  assert.equal((await result(preview(902))).orders[0].storeId, 902);
});

test('R13 · подтверждённая точка до отгрузки видит статус, после неё только свой документ', async () => {
  await confirm();
  const report = (role: 'north' | 'south') => result(f.api(role, 'store/orders/report?date=' + f.date));
  const pending = await report('north');
  assert.deepEqual(pending.pendingStoreIds, [901]);
  assert.deepEqual(pending.documents, []);
  const other = await report('south');
  assert.deepEqual(other.pendingStoreIds ?? [], []);
  assert.deepEqual(other.documents.map((d: { storeId: number }) => d.storeId), [902]);
  const archive = await result(f.api('north', 'store/orders/archive'));
  assert.equal(archive.orders[0].confirmed, true);
  assert.equal(archive.orders[0].issued, false);
  await ship();
  const sent = await report('north');
  assert.deepEqual(sent.pendingStoreIds ?? [], []);
  assert.deepEqual(sent.documents.map((d: { storeId: number }) => d.storeId), [901]);
  assert.equal(sent.documents[0].lines[0].batches[0].qty, 2);
  assert.equal((await result(f.api('north', 'store/orders/archive'))).orders[0].issued, true);
});

test('R9 · истечение срока при выписке отменяет документ, его номер и перевод в транзит', async () => {
  await confirm();
  const cargo = await loadCargo();
  const snapshot = async () => (await f.pool.query(`
    select (select count(*) from order_documents) as documents,
           (select jsonb_agg(c order by doc_year) from doc_counters c) as counters,
           (select jsonb_agg(jsonb_build_array(doc_year,doc_no) order by id) from store_orders) as numbers,
           (select jsonb_agg(b order by id) from pilot_batches b) as batches,
           (select jsonb_agg(a order by id) from pilot_allocations a) as allocations`)).rows[0];
  const before = await snapshot();
  // Только в тестовой БД и только после вставки накладной до конца её транзакции
  // часы показывают полночь дня истечения срока. Системное время не меняется.
  await f.pool.query(`
    create schema test_expiry;
    create function test_expiry.clock_timestamp() returns timestamptz language sql volatile as $$
      select min(expires_on)::timestamp at time zone 'Europe/Belgrade' from public.pilot_batches
    $$;
    create function test_expiry.advance_day() returns trigger language plpgsql as $$
      begin
        set local search_path = test_expiry, pg_catalog, public;
        return new;
      end
    $$;
    create trigger expiry_on_issue after insert on order_documents
      for each row execute function test_expiry.advance_day()`);
  try {
    const conflict = await result(f.api('office', 'production/ship', { ...cargo, key: key() }), 409);
    assert.match(conflict.error, /срок партии/);
    assert.deepEqual(await snapshot(), before);
  } finally {
    await f.pool.query('drop trigger expiry_on_issue on order_documents; drop schema test_expiry cascade');
  }
  assert.equal(Number((await action(1, 'ship', cargo)).docNo), 1);
});

test('R15 · две отправки одной комплектации одновременно с плановой выпиской списывают товар один раз', async () => {
  const { issueDateDocuments } = await import('../src/services/order-documents');
  await confirm();
  const cargo = await loadCargo();
  const send = () => f.api('office', 'production/ship', { ...cargo, key: key() });
  const [first, second, issued] = await Promise.all([send(), send(), issueDateDocuments(f.date, null)]);
  assert.deepEqual([first.status, second.status].sort(), [200, 409]);
  assert.equal(issued, 1);
  const { rows } = await f.pool.query('select store_id,doc_no::int from order_documents order by store_id');
  assert.deepEqual(rows, [{ store_id: 901, doc_no: 1 }, { store_id: 902, doc_no: 2 }]);
  const { rows: stock } = await f.pool.query(`
    select b.remaining::int, b.reserved::int, a.qty::int, a.state, d.store_id
    from pilot_batches b join pilot_allocations a on b.id=a.batch_id
    join order_documents d on a.document_id=d.id`);
  assert.deepEqual(stock, [{ remaining: 0, reserved: 0, qty: 2, state: 'transit', store_id: 901 }]);
});

test('R15 · старый документ без номера сохраняет своё обозначение при новой выписке', async () => {
  const { issueDateDocuments } = await import('../src/services/order-documents');
  const { orderReport } = await import('../src/services/order-report');
  await f.pool.query(`insert into order_documents(delivery_date, store_id, order_id, supplier, buyer, lines)
    select delivery_date, store_id, id, '{}', '{}', '[]' from store_orders where id=1`);
  assert.equal(await issueDateDocuments(f.date, null), 1);
  const { documents } = await orderReport(f.date, null);
  const year = f.date.slice(0, 4);
  assert.deepEqual(documents.map(d => d.number), [year + '-1', year + '-2']);
  const old = (await f.pool.query('select doc_no from order_documents where order_id=1')).rows[0];
  assert.equal(old.doc_no, null);
});

for (const productionFirst of [true, false]) {
  const first = productionFirst ? 'производство' : 'планировщик';
  test('R15 · первым работает ' + first + ', поздняя точка получает отдельный номер', async () => {
    const { issueDateDocuments } = await import('../src/services/order-documents');
    const { orderReport } = await import('../src/services/order-report');
    const { rows: [{ second }] } = await f.pool.query(
      'update store_orders set delivery_date=delivery_date+1 where id=2 returning delivery_date::text as second');
    await f.pool.query('insert into delivery_schedule(delivery_date) values($1)', [second]);
    const create = (role: 'north' | 'south', deliveryDate: string) => result(f.api(role, 'store/orders/current', {
      deliveryDate, items: [{ packagingId: 1, qty: 2 }],
    }, 'PUT'));
    if (productionFirst) {
      await confirm();
      await ship();
    } else {
      assert.equal(await issueDateDocuments(f.date, null), 1);
    }
    const initial = (await orderReport(f.date, 901)).documents[0].number;
    const { order: late } = await create('south', f.date);
    if (productionFirst) {
      // Две задачи планировщика не должны выписать второй экземпляр.
      const counts = await Promise.all([issueDateDocuments(f.date, null), issueDateDocuments(f.date, null)]);
      assert.equal(counts[0] + counts[1], 1);
    } else {
      await confirm(late.id);
      await ship(late.id);
    }
    assert.equal(await issueDateDocuments(f.date, null), 0);
    await create('north', second);
    assert.equal(await issueDateDocuments(second, null), 2);
    const { rows } = await f.pool.query('select order_id,doc_no,doc_year from order_documents');
    assert.equal(rows.length, 4);
    assert.ok(rows.every(r => r.doc_no != null && r.doc_year != null));
    const expected = rows.map(r => r.doc_year + '-' + r.doc_no).sort();
    assert.equal(new Set(expected).size, 4);
    const printed: string[] = [];
    for (const date of [f.date, second]) {
      const { documents } = await orderReport(date, null);
      printed.push(...documents.map(d => d.number));
    }
    assert.deepEqual(printed.sort(), expected);
    assert.equal((await orderReport(f.date, 901)).documents[0].number, initial);
  });
}
