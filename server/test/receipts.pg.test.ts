import { test } from 'node:test';
import assert from 'node:assert/strict';
import { accountingFixture } from './helpers/accounting';
import { productionScenario } from './helpers/production';

const f=accountingFixture();
const p=productionScenario(f);
const list=(role:'north'|'south'|'office'='north')=>p.read(f.api(role,'receipts'));
async function shipment(qty=2) {
  await f.pool.query('update store_order_items set qty=$1 where order_id=1',[qty]);
  await p.confirm(1);
  const batch=await p.produce(1,1,{planned:qty,output:qty});
  await p.ship(1,batch,qty);
  const [row]=await list();
  assert.equal(row.shipped,qty);
  assert.equal(row.batch,batch);
  return {id:row.id,accepted:qty,damaged:0,refused:0,excess:0,reason:'',key:'receive-001'};
}
const receive=(data:object)=>f.api('north','receipts',data);
const resolve=(data:object)=>f.api('admin','receipts/resolve',data);

test('В1 · из 8 приняты 7, недостача видна офису, повтор и параллельные запросы безопасны',async()=>{
  const data={...await shipment(8),accepted:7,reason:'Не хватает одной'};
  await Promise.all([p.read(receive(data)),p.read(receive(data))]);
  assert.equal((await receive({...data,accepted:8})).status,409);
  assert.equal((await receive({...data,key:'another-001'})).status,409);
  const [row]=await list('office');
  assert.deepEqual([row.accepted,row.available,row.unresolved,row.quarantined],[7,7,1,0]);
  const state=await p.read(f.api('office','production/order?orderId=1'));
  assert.equal(state.batches[0].transit,0);
  assert.equal(state.lines[0].shipped,8);
  const fix={id:data.id,key:'decide-001',decision:'shortage',reason:'Проверено с водителем'};
  assert.equal((await f.api('office','receipts/resolve',fix)).status,403);
  await p.read(resolve(fix));
  await p.read(resolve(fix));
  assert.equal((await resolve({...fix,reason:'Другая причина'})).status,409);
  assert.deepEqual(await list('office'),[]);
  assert.equal((await list())[0].shortage,1);
});

test('В1 · только адресат видит документ и фото, магазин не принимает решение за офис',async()=>{
  const data=await shipment();
  assert.deepEqual(await list('south'),[]);
  assert.equal((await f.api('south','receipts',data)).status,404);
  assert.equal((await f.api('office','receipts',data)).status,403);
  assert.equal((await f.api('north','receipts/resolve',data)).status,403);
  const photo='data:image/jpeg;base64,/9j/4AAQSkZJRg==';
  await p.read(receive({...data,photo,accepted:0,damaged:1,refused:1,excess:1,reason:'Бой и отказ'}));
  const url='receipts/'+data.id+'/photo';
  assert.equal((await f.api('south',url)).status,404);
  assert.equal((await p.read(f.api('office',url))).photo,photo);
  const [row]=await list('office');
  assert.deepEqual([row.quarantined,row.available],[3,0]);
  const fix={id:data.id,key:'return-001',decision:'returned',reason:'Принято в карантин центра'};
  await p.read(f.api('office','receipts/resolve',fix));
  const [closed]=await list();
  assert.deepEqual([closed.returned,closed.quarantined,closed.available],[3,0,0]);
  assert.equal((await f.pool.query('select remaining::int from pilot_batches')).rows[0].remaining,0);
});

test('В1 · ошибка количества, отсутствие причины и истечение срока не создают доступный остаток',async()=>{
  const data=await shipment();
  for(const bad of [{accepted:3},{accepted:1},{accepted:1.5},{damaged:-1},{accepted:0,excess:1,reason:'ошибка'}])
    assert.equal((await receive({...data,...bad})).status,400);
  await f.pool.query("update pilot_batches set produced_on=current_date-1,expires_on=current_date");
  assert.equal((await receive(data)).status,409);
  await p.read(receive({...data,accepted:0,refused:2,reason:'Просрочка'}));
  assert.equal((await list())[0].available,0);
});

test('В1 · два разных ключа конкурируют за одну партию, после срока доступность исчезает',async()=>{
  const data=await shipment();
  const requests=await Promise.all([receive(data),receive({...data,key:'receive-002'})]);
  assert.deepEqual(requests.map(r=>r.status).sort(),[200,409]);
  assert.equal((await list())[0].available,2);
  assert.deepEqual(await list('office'),[]);
  await f.pool.query('update pilot_batches set produced_on=current_date-1,expires_on=current_date');
  const [row]=await list();
  assert.deepEqual([row.accepted,row.available],[2,0]);
});
