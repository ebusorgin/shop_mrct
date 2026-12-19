// Исполняемые критерии приёмки. Запускать отдельно через test:accounting:gaps.
// После реализации переносить пройденные проверки в accounting.pg.test.ts.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { accountingFixture } from './helpers/accounting';

const f = accountingFixture();

test('G01 · А2 · подтверждение импорта сохраняет серию поставщика и явный срок', async () => {
  const { confirmImport } = await import('../src/routes/import');
  const { waybillId } = await confirmImport(f.invoice(), null);
  const { rows } = await f.pool.query(`
    select supplier_batch, expires_on::text from stock_lots where doc_id=$1`, [waybillId]);
  assert.deepEqual(rows, [{ supplier_batch: 'B-21', expires_on: f.date }]);
});

test('G02 · А3 · явно просроченная партия видна и без нормы в справочнике', async () => {
  const { nearExpiryRows } = await import('../src/services/stock-expiry');
  await f.pool.query('update materials set shelf_life_days=null where id=$1', [f.cabbage]);
  await f.pool.query('update stock_lots set expires_on=current_date-1 where product_id=$1', [f.cabbage]);
  const lots = (await nearExpiryRows()).filter(r => r.productId === f.cabbage);
  assert.deepEqual(lots.map(l => l.status), ['expired']);
});

for (const [id, condition, change] of [
  ['G03', 'просроченная', 'expires_on=current_date-1'],
  ['G04', 'ещё не поступившая', 'received_on=current_date+1'],
  ['G05', 'без подтверждённого срока у скоропортящегося сырья', "expires_on=null, expiry_source='unknown'"],
] as const) {
  test(id + ' · А3 · партия ' + condition + ' исключена из доступного остатка и расхода', async () => {
    const { tx } = await import('../src/db');
    const { fifoPreview, writeoffFifo } = await import('../src/services/stock');
    await f.pool.query('update stock_lots set ' + change + ' where product_id=$1', [f.cabbage]);
    const original = await f.balances();
    const preview = await tx(c => fifoPreview(c, f.cabbage, 1));
    let blocked = false;
    try {
      await tx(c => writeoffFifo(c, { productId: f.cabbage, qty: 1 }));
    } catch (error) {
      if ((error as { status?: number }).status !== 409) throw error;
      blocked = true;
    }
    assert.deepEqual({ enough: preview.enough, blocked }, { enough: false, blocked: true });
    assert.deepEqual(await f.balances(), original);
  });
}

test('G06 · А3 · FEFO выбирает ближайший срок раньше старшей партии и в расчёте, и при записи', async () => {
  const { tx } = await import('../src/db');
  const { fifoPreview, writeoffFifo } = await import('../src/services/stock');
  const { postWaybill } = await import('../src/routes/waybills');
  const id = await postWaybill(f.invoice(), f.invoice().items);
  const expected = Number((await f.pool.query('select id from stock_lots where doc_id=$1', [id])).rows[0].id);
  const preview = await tx(c => fifoPreview(c, f.cabbage, 1));
  const posted = await tx(c => writeoffFifo(c, { productId: f.cabbage, qty: 1 }));
  assert.deepEqual([preview.takes[0].lotId, posted.takes[0].lotId], [expected, expected]);
});

test('G09 · А3 · расход из старой партии не мешает сторно целой новой', async () => {
  const { tx } = await import('../src/db');
  const { writeoffFifo } = await import('../src/services/stock');
  const { postWaybill, reverseWaybill } = await import('../src/routes/waybills');
  const id = await postWaybill(f.invoice(), [{ ...f.invoice().items[0], expiresOn: f.later }]);
  await tx(c => writeoffFifo(c, { productId: f.cabbage, qty: 10, docType: 'store_delivery', docId: 1 }));
  assert.equal(await reverseWaybill(id, null), 1);
  const [s] = await f.balances();
  assert.deepEqual([s.qty, s.journal, s.lots], [9990, 9990, 9990]);
});

test('G14 · В4 · счётчик накладных за месяц считает документы', async () => {
  const res = await f.api('office', 'dashboard');
  assert.equal(res.status, 200);
  const { monthWaybills } = await res.json();
  assert.equal(monthWaybills.total, 1100);
  assert.equal(monthWaybills.cnt, 1);
});

test('G16 · А1 · сравнение поставщиков использует складские единицы и цену за кг', async () => {
  const { postWaybill } = await import('../src/routes/waybills');
  const { supplierPriceCompare } = await import('../src/services/supplier-price-compare');
  const { rows: [piece] } = await f.pool.query("select id, current_date::text today from units where code='шт'");
  await postWaybill({ number: 'KG', supplier: 'Вторая ферма', docDate: piece.today },
    [{ productId: f.cabbage, unitId: piece.id, qty: 2, price: 50, expiresOn: f.later }]);
  const { rows } = await supplierPriceCompare({ from: piece.today, to: piece.today });
  const offer = rows.find(r => r.materialId === f.cabbage)?.offers.find(o => o.supplier === 'Вторая ферма');
  assert.ok(offer);
  assert.deepEqual([offer.qty, offer.price, offer.lastPrice], [1, 100, 100]);
});
