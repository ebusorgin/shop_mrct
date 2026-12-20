import assert from 'node:assert/strict';
import { test } from 'node:test';
import { accountingFixture } from './helpers/accounting';

const f=accountingFixture();
const post=(path:string,body?:object)=>f.api('office','production/'+path,body);
async function result(request:Promise<Response>,status=200) {
  const response=await request;
  const data=await response.json();
  assert.equal(response.status,status,JSON.stringify(data).slice(0,280));
  return data;
}
const order=(orderId=1)=>result(post('order?orderId='+orderId));
let sequence=0;
const key=()=>'revision-'+(++sequence);
async function confirm(orderId=1) {
  const {version}=await order(orderId);
  await result(post('confirm',{orderId,version,key:key()}));
}
const request=(extras:object={})=>({orderId:1,skuId:1,planned:2,output:2,expiresOn:f.later,...extras});
async function produce(input=request()){
  const {version}=await result(post('preview',input));
  return result(post('produce',{...input,version,key:key()}));
}
const reserve=(orderId:number,batchId:number,qty:number)=>post('allocate',{orderId,batchId,qty,action:'reserve',key:key()});
const move=(orderId:number,allocationId:number,action:string)=>post('allocate',{orderId,allocationId,action,key:key()});
async function send(orderId:number,status=200) {
  const {cargoVersion}=await order(orderId);
  return result(post('ship',{orderId,version:cargoVersion,key:key()}),status);
}
async function loaded(orderId:number,batchId:number,qty:number) {
  const {id}=await result(reserve(orderId,batchId,qty));
  await result(move(orderId,id,'pick'));
  await result(move(orderId,id,'load'));
  return id;
}
async function yesterday() {
  const {rows:[day]}=await f.pool.query(`select ((clock_timestamp() at time zone 'Europe/Belgrade')::date-1)::text as yesterday`);
  return day.yesterday;
}
async function balances() {
  const {rows}=await f.pool.query(`select id,qty,avg_cost from packages order by id`);
  const {rows:[state]}=await f.pool.query(`select (select count(*) from pilot_batches) as batches,
    (select count(*) from movements) as raw,(select count(*) from package_movements) as packs,
    (select count(*) from order_documents) as documents,(select count(*) from doc_counters) as counters`);
  return {raw:await f.balances(),packages:rows,state};
}

test('R5 · отгрузка другой точке освобождает лимит, повторное восполнение не проходит',async()=>{
  await f.pool.query('update store_order_items set packaging_id=1 where order_id=2');
  await confirm(1);
  await confirm(2);
  const {batchId}=await produce();
  await loaded(2,batchId,2);
  assert.equal((await order(1)).lines[0].toProduce,0);
  assert.equal((await order(2)).lines[0].toProduce,0);
  await result(post('preview',request()),409);
  await result(post('preview',request({orderId:2})),409);
  await send(2);

  const {lines:[line]}=await order(1);
  assert.deepEqual([line.outstanding,line.toProduce],[2,2]);
  const {version}=await result(post('preview',request()));
  const attempts=await Promise.all([1,2].map(()=>post('produce',{...request(),version,key:key()})));
  assert.deepEqual(attempts.map(r=>r.status).sort(),[200,409]);
  const replacement=await attempts.find(r=>r.ok)!.json();
  await result(post('preview',request()),409);
  await loaded(1,replacement.batchId,2);
  await send(1);
  const {rows}=await f.pool.query('select qty::int,remaining::int,reserved::int from pilot_batches order by id');
  assert.deepEqual(rows,[{qty:2,remaining:0,reserved:0},{qty:2,remaining:0,reserved:0}]);
  assert.equal((await f.balances())[0].qty,8560);
});

test('R5 · снятие чужого резерва и частичное перераспределение сохраняют лимит по SKU',async()=>{
  await f.pool.query('update store_order_items set packaging_id=1 where order_id=2');
  await confirm(1);
  await confirm(2);
  const {batchId}=await produce();
  const {id}=await result(reserve(2,batchId,1));
  assert.equal((await order(2)).lines[0].toProduce,1);
  await result(move(2,id,'release'));
  assert.equal((await order(2)).lines[0].toProduce,2);
  assert.equal((await order(1)).lines[0].toProduce,0);
  await loaded(2,batchId,1);
  await send(2);
  assert.equal((await order(1)).lines[0].toProduce,1);
  await result(post('preview',request()),409);
  await produce(request({planned:1,output:1}));
  assert.equal((await order(1)).lines[0].toProduce,0);
});

test('R6 · выпуск с тарой нельзя провести вчерашним днём, движения сегодня имеют одно время',async()=>{
  await confirm();
  const past=await yesterday();
  await f.pool.query('update stock_lots set received_on=$1',[past]);
  const baseline=await balances();
  const input=request({producedOn:past});
  const error=await result(post('preview',input),409);
  assert.match(error.error,/тарой/);
  const {version}=await result(post('preview',request()));
  await result(post('produce',{...input,version,key:key()}),409);
  assert.deepEqual(await balances(),baseline);
  const {batchId}=await produce();
  const {rows:[check]}=await f.pool.query(`select count(distinct tx.created_at)::int as instants,
      count(distinct tx.source)::int as kinds,
      bool_and((tx.created_at at time zone 'Europe/Belgrade')::date=b.produced_on) as same_day
    from pilot_batches b join (
      select 'raw' source,doc_id,created_at from movements where doc_type='pilot_batch'
      union all select 'pack',doc_id,created_at from package_movements where doc_type='pilot_batch'
    ) tx on tx.doc_id=b.id where b.id=$1`,[batchId]);
  assert.deepEqual(check,{instants:1,kinds:2,same_day:true});
});

test('R9 · заказ за вчера не допускает сегодняшний выпуск и резерв более поздней партии другой точки',async()=>{
  const past=await yesterday();
  await f.pool.query('update store_orders set delivery_date=$1 where id=1',[past]);
  await f.pool.query('update store_order_items set packaging_id=1 where order_id=2');
  await confirm(1);
  await confirm(2);
  const {batchId}=await produce(request({orderId:2}));
  const baseline=await balances();
  const error=await result(post('preview',request()),409);
  assert.match(error.error,/позже даты доставки/);
  assert.equal((await order()).batches[0].available,0);
  await result(reserve(1,batchId,2),409);
  assert.deepEqual(await balances(),baseline);
});

test('R9 · прежний резерв по непригодной дате нельзя собрать, погрузить и отправить',async()=>{
  await confirm();
  const {batchId}=await produce();
  const {id}=await result(reserve(1,batchId,2));
  const baseline=await balances();
  const setDate=(date:string)=>f.pool.query('update store_orders set delivery_date=$1 where id=1',[date]);
  const past=await yesterday();
  await setDate(past);
  await result(move(1,id,'pick'),409);
  await setDate(f.date);
  await result(move(1,id,'pick'));
  await setDate(past);
  await result(move(1,id,'load'),409);
  await setDate(f.date);
  await result(move(1,id,'load'));
  await setDate(past);
  assert.equal((await order()).allocations[0].valid,false);
  await send(1,409);
  assert.deepEqual(await balances(),baseline);
  await result(move(1,id,'release'));
  assert.equal((await order()).batches[0].reserved,0);
});

test('R11 · срок в день доставки отклоняется до расхода, заготовка допустима в день использования',async()=>{
  await confirm();
  const input=request({expiresOn:f.date});
  const baseline=await balances();
  const error=await result(post('preview',input),409);
  assert.match(error.error,/Срок готовой продукции/);
  const {version}=await result(post('preview',request()));
  await result(post('produce',{...input,version,key:key()}),409);
  assert.deepEqual(await balances(),baseline);
  const prep=await produce(request({prepId:1,planned:720,output:720,expiresOn:f.date}));
  await produce(request({usePrep:[1]}));
  const {rows:[row]}=await f.pool.query('select remaining::int from pilot_batches where id=$1',[prep.batchId]);
  assert.equal(row.remaining,0);
  assert.equal((await f.balances())[0].qty,9280);
});

test('R11 · прежняя партия, негодная к доставке, сохраняет историю и допускает ровно одну замену',async()=>{
  await confirm();
  const old=await produce();
  await f.pool.query('update pilot_batches set expires_on=$1 where id=$2',[f.date,old.batchId]);
  await result(reserve(1,old.batchId,1),409);
  assert.equal((await order()).lines[0].toProduce,2);
  const replacement=await produce();
  await result(post('preview',request()),409);
  await loaded(1,replacement.batchId,2);
  await send(1);
  const {rows}=await f.pool.query('select remaining::int,cost::float8 from pilot_batches order by id');
  assert.deepEqual(rows,[{remaining:2,cost:old.cost},{remaining:0,cost:replacement.cost}]);
  assert.equal((await f.balances())[0].qty,8560);
});
