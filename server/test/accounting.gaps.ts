// Регрессии партийного учёта. Сохраняем G-номера исходного аудита.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { accountingFixture } from './helpers/accounting';

const f = accountingFixture();

async function primaryLot() {
  return (await f.pool.query('select id::int, received_on::text as today from stock_lots where product_id=$1', [f.cabbage])).rows[0];
}

test('А1 · unit и архив защищены при движениях и ненулевом остатке', async () => {
  const path = 'products/' + f.cabbage;
  const unitId = (await f.pool.query("select id from units where code='шт'")).rows[0].id;
  assert.equal((await f.api('admin',path,{ unitId },'PATCH')).status,409);
  assert.equal((await f.api('admin',path,{ active:false },'PATCH')).status,409);
  assert.equal((await f.api('admin',path,undefined,'DELETE')).status,409);
  assert.equal((await f.api('admin',path,{ unitId:f.gram },'PATCH')).status,200);
});

test('А1 · разнесение старого остатка без прихода, повтор и устаревший подсчёт', async () => {
  const { tx } = await import('../src/db');
  const { applyMovement } = await import('../src/services/stock');
  const productId = f.cabbage;
  const legacy = () => tx(c => applyMovement(c, { productId, type:'receipt', delta:100, unitCost:1 }));
  await legacy();
  assert.equal((await f.api('office','stock/counts',{productId})).status,403);
  const start = async () => (await f.api('admin','stock/counts',{productId})).json();
  const stale = await start();
  await legacy();
  const count = await start();
  const parts = [1,2].map(i => ({qty:100, price:1, receivedOn:count.today, supplierBatch:'O-'+i, expiresOn:f.later}));
  const close = (countId:number, items=parts) => f.api('admin','stock/opening',{countId, parts:items,reason:'Пересчёт'});
  assert.equal((await close(stale.id)).status,409);
  assert.deepEqual([count.qty,count.value],[200,200]);
  assert.equal((await close(count.id,[parts[0]])).status,409);
  assert.equal((await close(count.id,[parts[0],{...parts[1],price:2}])).status,409);
  assert.equal((await close(count.id,[parts[0],{...parts[1],receivedOn:''}])).status,400);
  assert.equal((await f.pool.query("select count(*)::int n from stock_lots where doc_type='opening'")).rows[0].n,0);
  const before = (await f.balances())[0];
  const receiptCount = async () => (await f.pool.query('select 1 from movements')).rowCount;
  const n = await receiptCount();
  const a = await close(count.id);
  assert.equal(a.status,200);
  const result = await a.json();
  assert.equal(result.lotIds.length,2);
  assert.deepEqual(await (await close(count.id)).json(),result);
  assert.equal(await receiptCount(),n);
  assert.deepEqual((await f.balances())[0],{...before,lots:before.qty});
  assert.equal((await f.api('admin','stock/counts',{productId})).status,409);
});

test('А2 · одна строка с разными ценами, сроками и разбиением при импорте и вручную', async () => {
  const { postWaybill, reverseWaybill } = await import('../src/routes/waybills');
  const { confirmImport } = await import('../src/routes/import');
  const today = (await primaryLot()).today;
  const before = await f.balances();
  const parts = [{qty:60,price:0.5,supplierBatch:'A',receivedOn:today,expiresOn:f.date},
    {qty:40,price:1.75,supplierBatch:'B',receivedOn:today,expiresOn:f.later}];
  const bill = {...f.invoice(),docDate:'2025-01-01',items:[{...f.invoice().items[0],parts}]};
  await assert.rejects(postWaybill(bill,[{...bill.items[0],parts:parts.slice(1)}]),{status:409});
  await assert.rejects(postWaybill(bill,[{...bill.items[0],price:2}]),{status:409});
  for (const mode of ['manual','import']) {
    const id = mode==='manual' ? (await (await f.api('office','waybills',bill)).json()).id
      : (await confirmImport(bill,null)).waybillId;
    const doc = await (await f.api('office','waybills/'+id)).json();
    assert.equal(doc.items.length,1);
    assert.equal(doc.items[0].lineNet,100);
    assert.deepEqual(doc.items[0].lots.map((p:any)=>[p.qty,p.unitCost,p.supplierBatch,p.receivedOn,p.expiresOn]),
      [[60,0.5,'A',today,f.date],[40,1.75,'B',today,f.later]]);
    assert.equal(await reverseWaybill(id,null),1);
    assert.deepEqual(await f.balances(),before);
  }
});

test('А3 · срок сегодня, +3 и +4, приоритет просрочки и полные счётчики при лимите 1', async () => {
  const { postWaybill } = await import('../src/routes/waybills');
  const { rows:[days] } = await f.pool.query(`select (now() at time zone 'Europe/Belgrade')::date::text today,
    ((now() at time zone 'Europe/Belgrade')::date+3)::text soon`);
  const item = f.invoice().items[0];
  await postWaybill(f.invoice(), [days.today,days.soon,f.date,undefined].map(expiresOn => ({...item,expiresOn})));
  const data = await (await f.api('office','dashboard?expiryLimit=1')).json();
  assert.equal(data.nearExpiry.length,1);
  assert.equal(data.nearExpiry[0].status,'expired');
  assert.deepEqual([data.expiry.expired,data.expiry.soon,data.expiry.unknown],[1,1,1]);
});

test('А3 · остаток на дату доставки, карантин, резерв, другой склад и бессрочность', async () => {
  const { tx } = await import('../src/db');
  const { fifoPreview } = await import('../src/services/stock');
  const { deliveryWriteoffPreview } = await import('../src/services/delivery-writeoff');
  const {id} = await primaryLot();
  const preview = () => tx(c=>fifoPreview(c,f.cabbage,500));
  await f.pool.query('update stock_lots set expires_on=$1 where id=$2',[f.date,id]);
  assert.equal((await preview()).enough,true);
  assert.equal((await deliveryWriteoffPreview(f.date,901)).canPost,false);
  await f.pool.query("update stock_lots set reserved_qty=9700 where id=$1",[id]);
  assert.equal((await preview()).available,300);
  await f.pool.query("update stock_lots set reserved_qty=0, location_code='other' where id=$1",[id]);
  assert.equal((await preview()).available,0);
  await f.pool.query("update stock_lots set location_code='central' where id=$1",[id]);
  const act = (kind:string) => f.api('admin','stock/lot-acts',{lotId:id,key:'lot-control-'+kind,reason:'Проверка',kind,noExpiry:true});
  assert.equal((await act('hold')).status,200);
  assert.equal((await preview()).available,0);
  assert.equal((await act('release')).status,200);
  assert.equal((await act('verify')).status,400);
  await f.pool.query('update materials set shelf_life_days=null where id=$1',[f.cabbage]);
  assert.equal((await act('verify')).status,200);
  assert.equal((await preview()).available,10000);
});

test('А3 · возврат после расхода, отдельные акты, ключ повтора и журнал конкретной партии', async () => {
  const { tx } = await import('../src/db');
  const { writeoffFifo } = await import('../src/services/stock');
  const { reverseWaybill } = await import('../src/routes/waybills');
  const {id} = await primaryLot();
  await tx(c=>writeoffFifo(c,{productId:f.cabbage,qty:150}));
  const act = (kind:string,qty:number,key='lot-test-'+kind) =>
    f.api('admin','stock/lot-acts',{lotId:id,key,kind,qty,reason:'Проверка'});
  assert.equal((await act('return',9900)).status,409);
  const [one,two] = await Promise.all([act('return',100),act('return',100)]);
  assert.equal(one.status,200);
  assert.deepEqual(await one.json(),await two.json());
  assert.equal((await act('return',200)).status,409);
  for (const kind of ['loss','surplus','shortage']) assert.equal((await act(kind,10)).status,200);
  const [b] = await f.balances();
  assert.deepEqual([b.qty,b.journal,b.lots],[9740,9740,9740]);
  const ledger = await (await f.api('office','stock/lots?productId='+f.cabbage)).json();
  assert.equal(ledger.find((p:any)=>p.id===id).acts.length,4);
  const moves = await (await f.api('office','stock/movements?lotId='+id)).json();
  assert.ok(moves.every((m:any)=>m.lotId===id));
  const {rows:[now]} = await f.pool.query("select (now() at time zone 'Europe/Belgrade')::date::text as today");
  const period = '&from='+now.today+'&to='+now.today;
  const filtered = await (await f.api('office','stock/movements?lotId='+id+'&type=writeoff'+period)).json();
  assert.equal(filtered.filter((m:any)=>m.docType==='lot_return' && m.lotId===id).length,1);
  assert.equal(moves.filter((m:any)=>m.docType==='lot_return').length,1);
  await assert.rejects(reverseWaybill(1,null),{status:409});
  assert.equal((await f.api('north','stock/lots?productId='+f.cabbage)).status,403);
});

test('А3 · граница местных суток при переходе на летнее и зимнее время', async () => {
  const { tx } = await import('../src/db');
  const { fifoPreview } = await import('../src/services/stock');
  const preview = (at:string) => tx(c=>fifoPreview(c,f.cabbage,1,at));
  for (const [expiry, prior, midnight] of [
    ['2024-04-01','2024-03-31T21:59:59Z','2024-03-31T22:00:00Z'],
    ['2024-10-28','2024-10-27T22:59:59Z','2024-10-27T23:00:00Z'],
  ]) {
    await f.pool.query("update stock_lots set received_on='2024-01-01', expires_on=$1 where product_id=$2", [expiry,f.cabbage]);
    assert.equal((await preview(prior)).enough,true);
    assert.equal((await preview(midnight)).blocked.expired,10000);
  }
});

test('А3 · гонка двух разных актов, нулевая цена и запрет утверждать из офиса', async () => {
  const { tx } = await import('../src/db');
  const { fifoPreview } = await import('../src/services/stock');
  const {id} = await primaryLot();
  const act = {lotId:id,kind:'shortage',reason:'Пересчёт',qty:7000,key:'count-first'};
  assert.equal((await f.api('office','stock/lot-acts',act)).status,403);
  const res = await Promise.all(['count-first','count-second'].map(key=>f.api('admin','stock/lot-acts',{...act,key})));
  assert.deepEqual(res.map(r=>r.status).sort(),[200,409]);
  const [b] = await f.balances();
  assert.deepEqual([b.qty,b.lots,b.journal],[3000,3000,3000]);
  await f.pool.query("update stock_lots set unit_cost=0 where id=$1", [id]);
  assert.equal((await tx(c=>fifoPreview(c,f.cabbage,1))).blocked.cost,3000);
});

test('А2 · ошибка последней части откатывает всю накладную и журнал', async () => {
  const bill = f.invoice();
  const item = bill.items[0];
  const before = await f.balances();
  const bad = { ...item, parts:[{qty:30,price:1},{qty:70,price:2}] };
  const res = await f.api('office','waybills',{ ...bill,items:[item,bad] });
  assert.equal(res.status,409);
  assert.deepEqual(await f.balances(),before);
  assert.equal((await f.pool.query('select 1 from waybills where number=$1',[bill.number])).rowCount,0);
});

test('В4 · несверенный остаток по единицам, возраст партий и столбцы Excel', async () => {
  const { tx } = await import('../src/db');
  const { applyMovement } = await import('../src/services/stock');
  await tx(c=>applyMovement(c,{productId:f.cabbage,type:'receipt',delta:300,unitCost:2}));
  const dash = await (await f.api('office','dashboard?expiryLimit=1')).json();
  assert.deepEqual(dash.expiry.uncoveredByUnit,{'г':300});
  const period = '?from='+f.date+'&to='+f.date;
  const response = await f.api('office','reports/charts'+period);
  assert.equal(response.status,200);
  const {stock} = await response.json();
  const gap = stock.aging.buckets.find((r:any)=>r.label==='Не сверено');
  assert.deepEqual(gap.quantities,{'г':300});
  assert.equal(gap.value,600);
  assert.equal(stock.aging.allocated,stock.total);
  const exported = await f.api('office','reports/charts-export'+period);
  assert.equal(exported.status,200);
  const { default: ExcelJS } = await import('exceljs');
  const book = new ExcelJS.Workbook();
  await book.xlsx.load(await exported.arrayBuffer());
  const sheet = book.getWorksheet('Возраст запасов')!;
  assert.ok(sheet);
  assert.ok(sheet.getColumn(6).values.includes('Не сверено'));
  assert.ok(sheet.getColumn(6).values.includes(600));
  assert.ok(sheet.getColumn(7).values.includes('Будущий приход'));
  assert.ok(sheet.getColumn(8).values.includes(stock.total));
});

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
