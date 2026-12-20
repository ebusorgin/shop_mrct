import assert from 'node:assert/strict';
import { test } from 'node:test';
import { accountingFixture } from './helpers/accounting';

const f = accountingFixture();
async function result(request:Promise<Response>,status=200) {
  const response=await request;
  const data=await response.json();
  assert.equal(response.status,status,JSON.stringify(data).slice(0,320));
  return data;
}
const current=async()=>(await result(f.api('north','store/orders/current?date='+f.date))).order;
const save=(body:object)=>f.api('north','store/orders/current',{deliveryDate:f.date,...body},'PUT');
const edit=(orderVersion:string,qty:number)=>f.api('office','orders/report/line',
  {orderId:1,packagingId:1,orderVersion,qty},'PUT');
const history=async(token?:string)=>(await result(f.api('admin','orders/history',{date:f.date,token}))).comparison;
const applySheet=async()=>history((await history()).token);
const production=()=>result(f.api('office','production/order?orderId=1'));
async function confirm() {
  const {version}=await production();
  await result(f.api('office','production/confirm',{orderId:1,version,key:'review-confirm'}));
  return production();
}
async function cell(row:string[]) {
  const {sheetsPool}=await import('../src/db-sheets');
  await sheetsPool.query("update google_sheet_tabs set rows=jsonb_set(rows,'{2}',$1::jsonb)",[JSON.stringify(row)]);
}

test('R1 · устаревшая форма не заменяет правки офиса или магазина',async()=>{
  const original=await current();
  const {documents}=await result(f.api('office','orders/report?date='+f.date+'&storeId=901'));
  assert.ok(original.orderVersion);
  assert.equal(documents[0].orderVersion,original.orderVersion);
  await result(edit(documents[0].orderVersion,7));
  const stale=await result(save({...original,comment:'Привезти утром'}),409);
  assert.equal(stale.details.current.items[0].qty,7);
  assert.deepEqual(await f.northQty(),[7]);
  await result(save({items:original.items}),409);
  const fresh=await current();
  await result(save({...fresh,comment:'Привезти утром'}));
  await result(edit(fresh.orderVersion,5),409);
  await result(save({...fresh,comment:'Из другой вкладки'}),409);
  assert.equal((await current()).comment,'Привезти утром');
  assert.deepEqual(await f.northQty(),[7]);
});

test('R1 · два одновременных сохранения одной версии дают один результат',async()=>{
  const {orderVersion}=await current();
  const responses=await Promise.all([edit(orderVersion,4),edit(orderVersion,6)]);
  assert.deepEqual(responses.map(r=>r.status).sort(),[200,409]);
  assert.deepEqual(await f.northQty(),[responses[0].ok?4:6]);
});

test('R2 · «г.» обозначает граммы, неизвестная и несовместимая единицы сохраняют прежнюю строку',async()=>{
  await f.sheetForNorth('100');
  await f.pool.query("update product_skus set price_basis='unit' where id=1");
  for (const unit of ['мл','ящик','упаковка?']) {
    await cell(['Салат',unit,'','100']);
    const preview=await history();
    assert.equal(preview.changes.length,0);
    assert.match(preview.issues[0].reason,/единицу/);
    await history(preview.token);
    assert.deepEqual(await f.northQty(),[2]);
  }
  await cell(['Салат','г.','','100']);
  assert.equal((await applySheet()).applied,1);
  assert.deepEqual(await f.northQty(),[1]);
  await cell(['Салат','','','1']);
  assert.equal((await applySheet()).applied,1);
  assert.deepEqual(await f.northQty(),[3]);
});

test('R3 · смена цены не переписывает происхождение количества',async()=>{
  await f.sheetForNorth('1');
  await applySheet();
  const [source]=(await production()).lines;
  assert.equal(source.origin,'sheet');
  assert.equal(source.sourceUnit,'кг');
  assert.ok(source.rounding>0);
  await f.pool.query('update product_skus set price=175 where id=1');
  const [frozen]=(await confirm()).lines;
  assert.equal(frozen.price,175);
  assert.ok(frozen.lineVersion>source.lineVersion);
  assert.deepEqual([frozen.packQty,frozen.origin,frozen.sourceUnit,frozen.rounding],[3,'sheet','кг',source.rounding]);
});

test('R8 · неактивная фасовка не импортируется, явный ноль позволяет снять старую строку',async()=>{
  await f.sheetForNorth('1');
  const initial=await history();
  await f.pool.query('update product_skus set is_active=false where id=1');
  await result(f.api('admin','orders/history',{date:f.date,token:initial.token}),409);
  const checked=await applySheet();
  assert.equal(checked.applied,0);
  assert.match(checked.issues[0].reason,/недоступна/);
  assert.deepEqual(await f.northQty(),[2]);
  await cell(['Салат','кг','','0']);
  assert.equal((await applySheet()).applied,1);
  assert.deepEqual(await f.northQty(),[]);
});

test('R10 · решение по 12 упаковкам не закрывает новое предложение на 25',async()=>{
  await confirm();
  await f.sheetForNorth('5,4');
  const queue=()=>result(f.api('admin','orders/history/conflicts'));
  await applySheet();
  const [first]=await queue();
  assert.equal(first.proposed[0].qty,12);
  await cell(['Салат','кг','','11,25']);
  await applySheet();
  const [second]=await queue();
  assert.equal(second.id,first.id);
  assert.equal(second.proposed[0].qty,25);
  assert.notEqual(first.version,second.version);
  const keep=(version?:string)=>f.api('admin','orders/history/conflicts/'+first.id+'/keep',{version,reason:'Сверено'});
  await result(keep(),409);
  await result(keep(first.version),409);
  assert.deepEqual(await queue(),[second]);
  await result(keep(second.version));
  assert.deepEqual(await queue(),[]);
  assert.deepEqual(await f.northQty(),[2]);
});

test('R14 · архивную строку можно оставить или явно снять, нельзя изменить скрыто',async()=>{
  await f.pool.query('insert into store_order_items(order_id,packaging_id,qty) values(1,2,3); update product_skus set archived=true,is_active=false where id=2');
  const original=await current();
  assert.equal(original.items[1].unavailable,true);
  await result(save({...original,comment:'Без замены'}));
  const items=[{packagingId:1,qty:6}];
  const {order}=await result(save({...await current(),items}));
  assert.deepEqual(order.items.map((i:any)=>[i.packagingId,i.qty]),[[1,6],[2,3]]);
  await result(save({...order,items:[...items,{packagingId:2,qty:1}]}),409);
  await result(save({...order,items,removedUnavailable:[1]}),409);
  await result(save({...order,items,removedUnavailable:[2]}));
  assert.deepEqual(await f.northQty(),[6]);
});
