import assert from 'node:assert/strict';
import { test } from 'node:test';
import { accountingFixture } from './helpers/accounting';
import { productionScenario } from './helpers/production';

const f=accountingFixture();
const {read,confirm,produce,ship}=productionScenario(f);
const stats=()=>read(f.api('admin','points/901/stats'));
const report=()=>read(f.api('office','reports/statistics?from='+f.date+'&to='+f.date+'&storeId=901&issuedOnly=1'));

test('R4 · заказ виден сразу, оборот, поставки и графики берут только фактическую отгрузку',async()=>{
  await confirm(1);
  const pending=await stats();
  assert.deepEqual([pending.orders.total,pending.revenue.net,pending.recentOrders.length],[1,0,0]);
  assert.equal((await report()).items.length,0);
  await ship(1,await produce(1,1),1);
  const original=await stats();
  assert.deepEqual([original.revenue.net,original.revenue.vat,original.revenue.gross],[150,30,180]);
  assert.deepEqual(original.recentOrders,[{id:1,deliveryDate:f.date,packages:1,positions:1,weightG:450,net:150}]);
  assert.equal(original.productTrends[0].totalNet,150);
  assert.equal(original.topProducts[0].packages,1);
  const month=original.monthly.find((m:{month:string})=>m.month===f.date.slice(0,7));
  if (month) assert.equal(month.net,150);
  await f.pool.query("update product_skus set price=999,qty_base=200 where id=1; update products set name='Правка каталога' where id=2");
  const after=await stats();
  for (const section of ['revenue','monthly','topProducts','productTrends','recentOrders'])
    assert.deepEqual(after[section],original[section],section);
  const office=await report();
  assert.equal(office.totals.revenue,150);
  assert.equal(office.totals.packages,1);
  const {orders}=await read(f.api('north','store/orders/archive'));
  assert.equal(orders[0].total,after.revenue.net);
});

test('R16 · оставшаяся в заказе фасовка не считается проданной при частичной отгрузке',async()=>{
  await f.pool.query("insert into store_order_items(order_id,packaging_id,qty) values(1,2,3)");
  await confirm(1);
  await ship(1,await produce(1,1),2);
  const {statisticsReport}=await import('../src/services/sales-report');
  for (const issuedOnly of [false,true]) {
    const r=await statisticsReport({from:f.date,to:f.date,storeId:901,catalogId:null,issuedOnly});
    assert.deepEqual([r.production.skus,r.items.length,r.production.skusNoSales],[2,1,1]);
  }
  // Продажа той же фасовки второй точке влияет только на общий срез.
  await confirm(2);
  await ship(2,await produce(2,2),1);
  const all=await statisticsReport({from:f.date,to:f.date,storeId:null,catalogId:null,issuedOnly:true});
  assert.equal(all.production.skusNoSales,0);
  assert.equal((await report()).production.skusNoSales,1);
});

test('R7 · отзыв серии объединяет накладные, находит заготовку и обе точки, отсекает другой материал и поставщика',async()=>{
  const {tx}=await import('../src/db');
  const {receiveWithLot}=await import('../src/services/stock');
  const {rows:[first]}=await f.pool.query("select id,doc_id from stock_lots where supplier_batch='C-01'");
  const {rows:[other]}=await f.pool.query("select product_id from stock_lots where supplier_batch='M-01'");
  await f.pool.query("update waybills set supplier_pib='101' where id=$1",[first.doc_id]);
  const receipt=async(number:string,pib:string,productId=f.cabbage,series='C-01')=>tx(async c=>{
    const {rows:[doc]}=await c.query('insert into waybills(number,supplier,supplier_pib) values($1,$2,$3) returning id',
      [number,'Учебная фирма',pib]);
    return Number(await receiveWithLot(c,{productId,type:'receipt',delta:720,unitCost:0.08,
      supplierBatch:series,expiresOn:f.date,docType:'waybill',docId:doc.id}));
  });
  const second=await receipt('SECOND','101');
  await confirm(1); await confirm(2);
  const prep=await produce(1,1,{prepId:1,planned:720,output:720});
  const north=await produce(1,1,{usePrep:[1]});
  await ship(1,north,2);
  const south=await produce(2,2);
  await ship(2,south,2);
  await receipt('OTHER SUPPLIER','102');
  await receipt('OTHER MATERIAL','101',other.product_id);
  await receipt('OTHER SERIES','101',f.cabbage,'C-02');
  const path='production/trace?seriesLotId=';
  for (const id of [first.id,second]) {
    const data=await read(f.api('office',path+id));
    assert.equal(data.series,'C-01');
    assert.equal(data.pib,'101');
    assert.deepEqual(data.lots.map((l:{id:number})=>l.id),[Number(first.id),second]);
    assert.equal(data.lots[1].remaining,0);
    assert.deepEqual(data.batches.map((b:{id:number})=>b.id),[prep,north,south]);
    assert.deepEqual(data.batches.flatMap((b:{destinations:{storeId:number}[]})=>b.destinations.map(d=>d.storeId)),[901,902]);
  }
  const single=await read(f.api('office','production/trace?lotId='+second));
  assert.deepEqual(single.map((b:{id:number})=>b.id),[prep,north]);
  assert.equal((await f.api('north',path+second)).status,403);
  assert.equal((await f.api('office',path+second+'&lotId=1')).status,400);
  await f.pool.query('update stock_lots set supplier_batch=null where id=$1',[second]);
  assert.equal((await f.api('office',path+second)).status,409);
});

test('R7 · без PIB объединяются только партии того же поставщика и материала',async()=>{
  const {tx}=await import('../src/db');
  const {receiveWithLot}=await import('../src/services/stock');
  const {rows:[first]}=await f.pool.query("select id,doc_id from stock_lots where supplier_batch='C-01'");
  const add=(docId:number)=>tx(c=>receiveWithLot(c,{productId:f.cabbage,type:'receipt',delta:50,unitCost:0.08,
    supplierBatch:'C-01',expiresOn:f.date,docType:'waybill',docId}));
  const second=await add(first.doc_id);
  const {rows:[other]}=await f.pool.query("insert into waybills(number,supplier) values('N02','Другой поставщик') returning id");
  await add(other.id);
  const series=await read(f.api('office','production/trace?seriesLotId='+second));
  assert.deepEqual(series.lots.map((l:{id:number})=>l.id),[Number(first.id),Number(second)]);
  assert.deepEqual(series.batches,[]);
});
