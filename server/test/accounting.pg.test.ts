import { test } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import assert from 'node:assert/strict';
import { accountingFixture } from './helpers/accounting';

const f = accountingFixture();

test('А3 · смешанный остаток блокирует расчёт и проведение всей доставки без побочных записей', async () => {
  const { applyMovement } = await import('../src/services/stock');
  const { tx } = await import('../src/db');
  await tx(c => applyMovement(c, { productId: f.cabbage, type: 'receipt', delta: 300, unitCost: 2 }));
  const original = await f.balances();
  const preview = await (await f.api('office', 'orders/delivery-writeoff/preview?date=' + f.date)).json();
  assert.equal(preview.canPost, false);
  assert.equal(preview.lines.find((l: { productId: number }) => l.productId === f.cabbage).uncovered, 300);
  const post = await f.api('office', 'orders/delivery-writeoff', { date: f.date, version:preview.version }, 'POST', 'mixed-stock');
  assert.equal(post.status, 409);
  assert.match((await post.json()).error, /300/);
  assert.deepEqual(await f.balances(), original);
  for (const table of ['store_delivery_writeoffs', 'pilot_writeoff_commands']) {
    assert.equal((await f.pool.query('select 1 from ' + table)).rowCount, 0);
  }
  assert.equal((await f.pool.query("select 1 from audit_log where entity='store_order' and action='post'")).rowCount, 0);
});

test('А4 · открытый заказ принимает только показанные изменения, повтор старого сравнения отклонён', async () => {
  await f.sheetForNorth('1,8');
  const api = (token?: string) => f.api('admin', 'orders/history', { date: f.date, token });
  const { comparison } = await (await api()).json();
  assert.deepEqual(await f.northQty(), [2]);
  assert.equal((await (await api(comparison.token)).json()).comparison.applied, 1);
  assert.deepEqual(await f.northQty(), [4]);
  assert.equal((await api(comparison.token)).status, 409);
  assert.equal((await f.pool.query("select 1 from audit_log where entity='store_order' and action='sync'")).rowCount, 1);
});

test('А5 · частичная выписка сохраняет обе точки в архиве и в базе месячного экспорта', async () => {
  const { issueOrderDocument } = await import('../src/services/order-documents');
  const { salesMeasures } = await import('../src/services/sales-report');
  await issueOrderDocument({ deliveryDate: f.date, storeId: 901, supplier: {
    name: 'Тест', address: '', pib: '', mbr: '', account: '',
  }, vatRate: 20 });
  await f.pool.query('update product_skus set price=700');
  const archive = await (await f.api('office', 'orders/archive')).json();
  assert.deepEqual(archive.orders.map((o: { issued: boolean; total: number }) => [o.issued, o.total]),
    [[true, 300], [false, 1400]]);
  const totals = await salesMeasures({ from: f.date, to: f.date, storeId: null, catalogId: null });
  assert.deepEqual(totals.map(m => m.revenue).sort((a,b) => a-b), [300, 1400]);
});

test('G11 · А5 · смена веса фасовки после выписки не меняет уже подтверждённую потребность', async () => {
  const { issueDateDocuments } = await import('../src/services/order-documents');
  const { deliveryWriteoffPreview } = await import('../src/services/delivery-writeoff');
  await issueDateDocuments(f.date, null);
  const prior = await deliveryWriteoffPreview(f.date, 901);
  await f.pool.query('update product_skus set qty_base=900 where qty_base=450');
  const later = await deliveryWriteoffPreview(f.date, 901);
  assert.deepEqual(later.lines.map(l => l.qty), prior.lines.map(l => l.qty));
});

test('А7 · два одновременных запроса с одним ключом возвращают один результат, замена параметров запрещена', async () => {
  const {version} = await (await f.api('office','orders/delivery-writeoff/preview?date='+f.date+'&storeId=901')).json();
  const post = (storeId: number, key?: string) =>
    f.api('office', 'orders/delivery-writeoff', { date: f.date, storeId, version }, 'POST', key);
  assert.equal((await post(901)).status, 400);
  const key = 'same-writeoff-key';
  const [a, b] = await Promise.all([post(901, key), post(901, key)]);
  assert.deepEqual([a.status, b.status], [201, 201]);
  const result = await a.json();
  assert.deepEqual(await b.json(), result);
  assert.deepEqual(await (await post(901, key)).json(), result);
  assert.equal((await post(902, key)).status, 409);
  assert.equal((await post(901, 'another-key')).status, 409);
  assert.equal((await f.pool.query('select 1 from pilot_writeoff_commands')).rowCount, 1);
  assert.equal((await f.balances())[0].qty, 9280);
});

test('А7 · разные магазины одной даты проводят свои заказы по одному разу', async () => {
  const { postDeliveryWriteoff } = await import('../src/services/delivery-writeoff');
  const results = await Promise.all([901, 902].map(id => postDeliveryWriteoff(f.date, id, null)));
  assert.deepEqual(results.map(r => r.orders), [1, 1]);
  assert.equal((await f.balances())[0].qty, 7680);
  await assert.rejects(postDeliveryWriteoff(f.date, null, null), { status: 409 });
});

test('А4 · офис и магазин не меняют выписанный заказ и заказ после списания', async () => {
  const { issueOrderDocument } = await import('../src/services/order-documents');
  const { postDeliveryWriteoff } = await import('../src/services/delivery-writeoff');
  await issueOrderDocument({ deliveryDate: f.date, storeId: 901, supplier: {
    name: 'Тест', address: '', pib: '', mbr: '', account: '',
  }, vatRate: 20 });
  await postDeliveryWriteoff(f.date, 902, null);
  const items = await f.pool.query(`select o.id as "orderId",o.store_id,i.packaging_id as "packagingId"
     from store_orders o join store_order_items i on i.order_id=o.id`);
  for (const { orderId, store_id, packagingId } of items.rows) {
    const office = await f.api('office', 'orders/report/line', { orderId, packagingId, qty: 3 }, 'PUT');
    assert.equal(office.status, 409);
    const sort = await f.api('office', 'orders/report/order', { orderId, packagingIds: [packagingId] }, 'PUT');
    assert.equal(sort.status, 409);
    const shop = await f.api(store_id === 901 ? 'north' : 'south', 'store/orders/current',
      { deliveryDate: f.date, items: [{ packagingId, qty: 3 }] }, 'PUT');
    assert.equal(shop.status, 409);
    assert.match((await shop.json()).error, /выписан|списание/);
  }
  assert.deepEqual(await f.northQty(), [2]);
});

test('А4 · сравнение не пишет данные, конфликт повторного импорта сохраняется один раз с автором', async () => {
  const { issueDateDocuments } = await import('../src/services/order-documents');
  await f.sheetForNorth('1,8');
  const compare = async (token?: string) => f.api('admin', 'orders/history', { date: f.date, token });
  const original = await (await compare()).json();
  assert.equal(original.comparison.changes[0].reason, null);
  await issueDateDocuments(f.date, null);
  assert.equal((await compare(original.comparison.token)).status, 409);
  const { comparison } = await (await compare()).json();
  assert.equal(comparison.changes.length, 1);
  assert.ok(comparison.changes[0].reason);
  assert.equal((await f.pool.query('select 1 from pilot_order_conflicts')).rowCount, 0);
  for (let i=0; i<2; i++) assert.equal((await compare(comparison.token)).status, 200);
  const queue = await (await f.api('admin', 'orders/history/conflicts')).json();
  assert.equal(queue.length, 1);
  assert.equal(queue[0].login, 'pilot-admin');
  assert.equal(queue[0].before[0].qty, 2);
  assert.equal(queue[0].proposed[0].qty, 4);
  const keep = 'orders/history/conflicts/' + queue[0].id + '/keep';
  assert.equal((await f.api('office', keep, { reason: 'сверено' })).status, 403);
  assert.equal((await f.api('admin', keep, { reason: 'сверено', version:queue[0].version })).status, 200);
  assert.equal((await compare(comparison.token)).status, 200);
  assert.deepEqual(await (await f.api('admin', 'orders/history/conflicts')).json(), []);
  assert.deepEqual(await f.northQty(), [2]);
});

test('А4 · импорт без изменений сохраняет исходный заказ, время и журнал', async () => {
  await f.sheetForNorth('0,9');
  const snapshot = async () => (await f.pool.query(`select updated_at::text,
    (select count(*) from audit_log) n from store_orders where store_id=901`)).rows;
  const prior = await snapshot();
  const preview = await (await f.api('admin', 'orders/history', { date: f.date })).json();
  assert.deepEqual(preview.comparison.changes, []);
  const apply = await f.api('admin', 'orders/history', { date: f.date, token: preview.comparison.token });
  assert.equal((await apply.json()).comparison.applied, 0);
  assert.deepEqual(await snapshot(), prior);
});

test('А5 · исправление хранит предыдущий документ, архив и экспорт используют одну цену и количество', async () => {
  const { issueDateDocuments, loadIssuedDocuments, updateIssuedDocument } = await import('../src/services/order-documents');
  const { salesMeasures } = await import('../src/services/sales-report');
  await issueDateDocuments(f.date, null);
  const [initial] = await loadIssuedDocuments(f.date, 901);
  await updateIssuedDocument({ deliveryDate: f.date, storeId: 901, actor: null, reason: 'сверка',
    changes: [{ packagingId: initial.lines[0].packagingId, price: 170, packQty: 3 }] });
  await f.pool.query('update product_skus set price=999, qty_base=10');
  const { rows: [rev] } = await f.pool.query('select before_document, reason from pilot_document_revisions');
  assert.equal(rev.reason, 'сверка');
  assert.equal(rev.before_document.lines[0].price, 150);
  const archive = await f.api('north', 'store/orders/archive');
  assert.equal(archive.status, 200);
  const { orders } = await archive.json();
  assert.equal(orders.length, 1);
  assert.deepEqual([orders[0].packages, orders[0].weightG, orders[0].total], [3, 1350, 510]);
  assert.ok(!('cost' in orders[0].items[0]));
  const [measure] = await salesMeasures({ from: f.date, to: f.date, storeId: 901, catalogId: null });
  assert.equal(measure.revenue, 510);
});

test('А6 · разделение действий при прямых запросах, включая альтернативное изменение цены', async () => {
  for (const [path, method] of [['reports/skus','PATCH'],['recipes/1','PUT'],['stock/adjustments','POST'],
    ['packages/1','PATCH'],['waybills/1/reverse','POST'],['orders/report/lines','PUT']]) {
    assert.equal((await f.api('office', path, {}, method)).status, 403, path);
  }
  assert.equal((await f.api('office', 'packages/movements', { type: 'writeoff' })).status, 403);
  assert.equal((await f.api('north', 'waybills', f.invoice())).status, 403);
  const receipt = await f.api('office', 'waybills', f.invoice());
  assert.equal(receipt.status, 201);
  const url = 'waybills/' + (await receipt.json()).id + '/reverse';
  assert.equal((await f.api('admin', url, {})).status, 400);
  assert.equal((await f.api('admin', url, { reason: 'ошибка количества' })).status, 200);
});

test('А6 · сбой аудита откатывает строку заказа, расход, ключ повтора и обе записи склада', async () => {
  await f.pool.query(`alter table audit_log add constraint test_audit_rejection
    check (entity <> 'store_order') not valid`);
  const { rows: [row] } = await f.pool.query(`select order_id as "orderId",packaging_id as "packagingId"
    from store_order_items order by order_id limit 1`);
  const original = await f.balances();
  const {order} = await (await f.api('north','store/orders/current?date='+f.date)).json();
  const edit = await f.api('office', 'orders/report/line', { ...row, qty: 5, orderVersion:order.orderVersion }, 'PUT');
  assert.equal(edit.status, 500);
  assert.deepEqual(await f.northQty(), [2]);
  const {version} = await (await f.api('office','orders/delivery-writeoff/preview?date='+f.date)).json();
  const post = () => f.api('office', 'orders/delivery-writeoff', { date: f.date,version }, 'POST', 'audit-failure-key');
  assert.equal((await post()).status, 500);
  assert.deepEqual(await f.balances(), original);
  assert.equal((await f.pool.query('select 1 from store_delivery_writeoffs')).rowCount, 0);
  assert.equal((await f.pool.query('select 1 from pilot_writeoff_commands')).rowCount, 0);
  await f.pool.query('alter table audit_log drop constraint test_audit_rejection');
  assert.equal((await post()).status, 201);
});

test('G07 · А3 · корректировка без выбора партии не расходится с партийным остатком', async () => {
  const res = await f.api('admin', 'stock/adjustments', { productId: f.cabbage, delta: -10, comment: 'Пересчёт' });
  assert.equal(res.status, 409);
  const [s] = await f.balances();
  assert.equal(s.qty, res.ok ? 9990 : 10000);
  assert.deepEqual([s.journal, s.lots], [s.qty, s.qty]);
});

test('G08 · А3 · стоимость старого остатка сохраняется при расходе из новой партии', async () => {
  const { tx } = await import('../src/db');
  const { applyMovement, receiveWithLot, writeoffFifo } = await import('../src/services/stock');
  const { rows: [m] } = await f.pool.query(`insert into materials(name,category_id,unit_id)
    select 'Старый остаток',category_id,unit_id from materials where id=$1 returning id`, [f.cabbage]);
  await tx(async c => {
    await applyMovement(c, { productId: m.id, type: 'receipt', delta: 100, unitCost: 1 });
    await receiveWithLot(c, { productId: m.id, type: 'receipt', delta: 100, unitCost: 3, expiresOn: f.later });
  });
  // До раскладки допустим также явный отказ. Стоимость при любом исходе должна сохраниться.
  let spent = 0;
  try {
    spent = (await tx(c => writeoffFifo(c, { productId: m.id, qty: 50 }))).cost;
  } catch (error) {
    if ((error as { status?: number }).status !== 409) throw error;
  }
  const { rows: [s] } = await f.pool.query('select (qty*avg_cost)::float8 value from stock where product_id=$1', [m.id]);
  assert.equal(Math.round((s.value + spent) * 100) / 100, 400);
});

test('G10 · А5 · свод сохраняет вторую точку при частичной выписке', async () => {
  const { issueOrderDocument } = await import('../src/services/order-documents');
  const { ensureDeliveryDocNumbers } = await import('../src/services/order-numbering');
  const { orderReport } = await import('../src/services/order-report');
  await ensureDeliveryDocNumbers(f.date);
  const supplier = { name: 'Тест', address: '', pib: '', mbr: '', account: '' };
  assert.equal(await issueOrderDocument({ deliveryDate: f.date, storeId: 901, supplier, vatRate: 20 }), true);
  const { documents } = await orderReport(f.date, null);
  assert.deepEqual(documents.map(d => d.storeId).sort(), [901, 902]);
  assert.ok(documents.find(d => d.storeId === 901)?.issuedAt);
  assert.equal(documents.find(d => d.storeId === 902)?.issuedAt, undefined);
});

test('G12 · А7 · предварительный расчёт не выдаёт номера документов', async () => {
  const { deliveryWriteoffPreview } = await import('../src/services/delivery-writeoff');
  await deliveryWriteoffPreview(f.date, null);
  assert.equal((await f.pool.query('select 1 from store_orders where doc_no is not null')).rowCount, 0);
});

test('G13 · А7 · одновременные списания всей даты и одного магазина не пересекаются', async () => {
  const { postDeliveryWriteoff } = await import('../src/services/delivery-writeoff');
  // Задерживаем обе транзакции перед расходом. PostgreSQL сам управляет блокировками.
  const gate = await f.pool.connect();
  let calls: Promise<PromiseSettledResult<unknown>[]> | undefined;
  let bothWaiting = false;
  try {
    await gate.query('begin');
    await gate.query('select 1 from stock order by product_id for update');
    calls = Promise.allSettled([postDeliveryWriteoff(f.date, null, null), postDeliveryWriteoff(f.date, 901, null)]);
    const deadline = Date.now() + 5000;
    while (Date.now() < deadline) {
      const result = await f.pool.query(`select count(*)::int waiting from pg_stat_activity
        where datname=current_database() and wait_event_type='Lock'`);
      if (result.rows[0].waiting >= 2) {
        bothWaiting = true;
        break;
      }
      await delay(20);
    }
  } finally {
    await gate.query('rollback');
    gate.release();
  }
  const results = await calls;
  assert.ok(results);
  for (const r of results) if (r.status === 'rejected') assert.equal(r.reason.status, 409);
  assert.ok(bothWaiting, 'Не удалось воспроизвести одновременное проведение');
  const documents = (await f.pool.query('select store_id from store_delivery_writeoffs')).rows;
  const [s] = await f.balances();
  assert.deepEqual({ successes: results.filter(r => r.status === 'fulfilled').length,
    documents: documents.length, balance: s.qty }, {
    successes: 1, documents: 1, balance: documents[0]?.store_id == null ? 7680 : 9280,
  });
  assert.deepEqual([s.lots, s.journal], [s.qty, s.qty]);
});

test('G15 · А4 · импорт листа не перезаписывает заказ за выписанную дату', async () => {
  const { issueDateDocuments } = await import('../src/services/order-documents');
  const { importOrderHistory } = await import('../src/services/order-history');
  await issueDateDocuments(f.date, null);
  await f.sheetForNorth('1,8');
  try {
    await importOrderHistory([f.date]);
  } catch (error) {
    if ((error as { status?: number }).status !== 409) throw error;
  }
  assert.deepEqual(await f.northQty(), [2]);
});

test('А1 · две фасовки в штуках дают отдельные партии в граммах с полной стоимостью', async () => {
  const pieces = (await f.pool.query("select id from units where code='шт'")).rows[0].id;
  const { postWaybill } = await import('../src/routes/waybills');
  const line = { productId: f.cabbage, unitId: pieces, qty: 2, price: 110, expiresOn: f.date };
  const id = await postWaybill({ number: 'PIECES', supplier: 'Тест', docDate: null },
    [{ ...line, supplierBatch: 'A' }, { ...line, supplierBatch: 'B', price: 120 }]);
  const { rows } = await f.pool.query(`
    select l.supplier_batch batch, l.expires_on::text expiry, i.conversion_factor::float8 factor,
           l.qty::float8 qty, (l.qty*l.unit_cost)::float8 amount, m.qty::float8 delta
      from stock_lots l join waybill_items i on l.waybill_item_id=i.id
      join movements m on m.lot_id=l.id where i.waybill_id=$1 order by batch`, [id]);
  assert.deepEqual(rows, [
    { batch: 'A', expiry: f.date, factor: 500, qty: 1000, amount: 220, delta: 1000 },
    { batch: 'B', expiry: f.date, factor: 500, qty: 1000, amount: 240, delta: 1000 },
  ]);
});

test('А2 · ошибка второй строки откатывает заголовок, строки и склад', async () => {
  const { postWaybill } = await import('../src/routes/waybills');
  const original = await f.balances();
  const item = f.invoice().items[0];
  await assert.rejects(postWaybill(f.invoice(), [item, { ...item, qty: 0 }]), { status: 400 });
  assert.deepEqual(await f.balances(), original);
  assert.equal((await f.pool.query('select 1 from waybills')).rowCount, 1);
  assert.equal((await f.pool.query('select 1 from waybill_items')).rowCount, 2);
});

test('А2 · импорт проверяет итог, повтор не удваивает приход', async () => {
  const { confirmImport } = await import('../src/routes/import');
  const bill = f.invoice();
  await assert.rejects(confirmImport({ ...bill, docTotals: { ...bill.docTotals, net: 999 } }, null), /Сумма строк/);
  await confirmImport(bill, null);
  await assert.rejects(confirmImport(bill, null), /уже проведена/);
  const [s] = await f.balances();
  assert.deepEqual([s.qty, s.journal, s.lots], [10100, 10100, 10100]);
});

test('А3 · два слоя с разной ценой, расход и средняя цена остатка', async () => {
  const { tx } = await import('../src/db');
  const { fifoPreview, writeoffFifo } = await import('../src/services/stock');
  const { postWaybill } = await import('../src/routes/waybills');
  await postWaybill(f.invoice(), [{ ...f.invoice().items[0], expiresOn: f.later }]);
  const preview = await tx(c => fifoPreview(c, f.cabbage, 10050));
  const posted = await tx(c => writeoffFifo(c, { productId: f.cabbage, qty: 10050 }));
  assert.deepEqual(posted.takes, preview.takes);
  assert.deepEqual(posted.takes.map(t => t.qty), [10000, 50]);
  assert.equal(new Set(posted.takes.map(t => t.lotId)).size, 2);
  assert.equal(posted.cost, 850);
  assert.deepEqual((await f.balances())[0], { name: 'Капуста', qty: 50, journal: 50, lots: 50, cost: 1 });
});

test('А4 · локальная копия листа, 1,1 кг округляется до трёх упаковок по 450 г', async () => {
  const { importOrderHistory } = await import('../src/services/order-history');
  await f.sheetForNorth('1,1');
  const result = await importOrderHistory([f.date]);
  assert.deepEqual([result.orders, result.positions, result.rounded], [1, 1, 1]);
  assert.deepEqual(await f.northQty(), [3]);
  assert.equal((await f.pool.query('select 1 from store_orders')).rowCount, 2);
});

test('А5 · исправление выданного документа требует причины и оставляет исходный заказ', async () => {
  const { issueDateDocuments, updateIssuedDocument, loadIssuedDocuments } = await import('../src/services/order-documents');
  await issueDateDocuments(f.date, null);
  const [initial] = await loadIssuedDocuments(f.date, 901);
  const changes = [{ packagingId: initial.lines[0].packagingId, packQty: 3 }];
  const edit = (reason: string) => updateIssuedDocument({
    deliveryDate: f.date, storeId: 901, changes, reason, actor: null,
  });
  await assert.rejects(edit(' '), { status: 400 });
  assert.equal(await edit('Сверено с документом'), 1);
  const [corrected] = await loadIssuedDocuments(f.date, 901);
  assert.equal(corrected.lines[0].packQty, 3);
  assert.deepEqual(await f.northQty(), [2]);
});

test('А5–А6 · повторная выписка, смена цен, доступ магазина только к своей точке без себестоимости', async () => {
  const { issueDateDocuments } = await import('../src/services/order-documents');
  assert.equal(await issueDateDocuments(f.date, null), 2);
  await f.pool.query('update product_skus set price=999, qty_base=100');
  await f.pool.query('update store_order_items set qty=8');
  assert.equal(await issueDateDocuments(f.date, null), 0);
  for (const [role, own, other, price] of [['north', 901, 902, 150], ['south', 902, 901, 300]] as const) {
    const res = await f.api(role, 'store/orders/report?date=' + f.date + '&storeId=' + other + '&includeCost=true');
    assert.equal(res.status, 200);
    const { documents } = await res.json();
    assert.deepEqual(documents.map((d: { storeId: number }) => d.storeId), [own]);
    const [line] = documents[0].lines;
    assert.deepEqual([line.price, line.packQty], [price, 2]);
    assert.ok(!('cost' in line || 'costTotal' in line));
    assert.equal((await f.api(role, 'stock/adjustments', { productId: f.cabbage, delta: 5 })).status, 403);
  }
  assert.equal((await f.balances())[0].qty, 10000);
});

test('Б1 · потери полуфабриката учитываются один раз, косвенный цикл блокирует расчёт', async () => {
  const { deliveryWriteoffPreview } = await import('../src/services/delivery-writeoff');
  await f.pool.query('update product_nodes set loss_pct=20 where material_id=$1', [f.cabbage]);
  const preview = await deliveryWriteoffPreview(f.date, 901);
  assert.equal(preview.lines.find(l => l.productId === f.cabbage)?.qty, 900);
  await f.pool.query(`update product_nodes set material_id=null,
    sub_product_id=(select product_id from product_skus limit 1) where material_id=$1`, [f.cabbage]);
  await assert.rejects(deliveryWriteoffPreview(f.date, 901), /Циклическая/);
});

test('Б3 · тара ведёт отдельный журнал, нехватка откатывает списание всего комплекта', async () => {
  const { tx } = await import('../src/db');
  const { applyPackageMovement } = await import('../src/services/package-stock');
  const { rows: [jar, lid] } = await f.pool.query('select id from packages where qty=20 order by id');
  await assert.rejects(tx(async c => {
    await applyPackageMovement(c, { packageId: jar.id, type: 'writeoff', delta: -2 });
    await applyPackageMovement(c, { packageId: lid.id, type: 'writeoff', delta: -21 });
  }), { status: 409 });
  assert.equal((await f.pool.query('select 1 from packages where qty=20')).rowCount, 4);
  assert.equal((await f.pool.query("select 1 from package_movements where type='writeoff'")).rowCount, 0);
});

test('Б5 · два заказа → полуфабрикат → сырьё → движения и стоимость, повтор по точке отклонён', async () => {
  const { deliveryWriteoffPreview, postDeliveryWriteoff } = await import('../src/services/delivery-writeoff');
  const preview = await deliveryWriteoffPreview(f.date, null);
  assert.equal(preview.canPost, true);
  assert.equal(preview.totalCost, 220.4);
  const posted = await postDeliveryWriteoff(f.date, null, null);
  assert.equal(posted.totalCost, preview.totalCost);
  assert.equal(posted.orders, 2);
  await assert.rejects(postDeliveryWriteoff(f.date, 901, null), { status: 409 });
  const result = await f.pool.query(`select qty::float8 delta, lot_id from movements
    where doc_type='store_delivery' and doc_id=$1 order by qty`, [posted.id]);
  assert.deepEqual(result.rows.map(r => r.delta), [-2320, -580]);
  assert.ok(result.rows.every(r => r.lot_id != null));
  assert.deepEqual((await f.balances()).map(s => [s.qty, s.journal, s.lots]),
    [[7680, 7680, 7680], [4420, 4420, 4420]]);
});

test('Б5 · нехватка одного компонента блокирует весь документ без движений', async () => {
  const { deliveryWriteoffPreview, postDeliveryWriteoff } = await import('../src/services/delivery-writeoff');
  await f.pool.query('update store_order_items set qty=13 where packaging_id in (select id from product_skus where qty_base=1000)');
  const original = await f.balances();
  const preview = await deliveryWriteoffPreview(f.date, null);
  assert.equal(preview.shortages, 1);
  assert.equal(preview.canPost, false);
  await assert.rejects(postDeliveryWriteoff(f.date, null, null), { status: 409 });
  assert.deepEqual(await f.balances(), original);
  assert.equal((await f.pool.query('select 1 from store_delivery_writeoffs')).rowCount, 0);
});
