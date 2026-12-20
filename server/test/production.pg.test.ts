import assert from 'node:assert/strict';
import { test } from 'node:test';
import { accountingFixture } from './helpers/accounting';

const f = accountingFixture();
const api = (path:string,body?:object,role:'office'|'admin'|'north'='office')=>f.api(role,'production/'+path,body);
async function result(req:Promise<Response>,status=200) {
  const r = await req;
  const data = await r.json();
  assert.equal(r.status,status,JSON.stringify(data).slice(0,260));
  return data;
}
const order = (id=1)=>result(api('order?orderId='+id));
async function confirm(id=1) {
  const {version} = await order(id);
  await result(api('confirm',{orderId:id,version,key:'confirm-'+id}));
  return order(id);
}
function request(p:any,overrides:object={}) {
  return {orderId:p.id,skuId:p.lines[0].packagingId,planned:2,output:2,expiresOn:f.later,...overrides};
}
const preview = (p:object)=>result(api('preview',p));
async function produce(input:object,key='produce-001') {
  const {version} = await preview(input);
  return result(api('produce',{...input,key,version}));
}
const editVersion = async()=>(await result(f.api('north','store/orders/current?date='+f.date))).order.orderVersion;
const change = async(qty:number)=>f.api('office','orders/report/line',{orderId:1,packagingId:1,qty,orderVersion:await editVersion()},'PUT');
const alloc = (action:string,fields:object,key='allocate-'+action,orderId=1)=>api('allocate',{orderId,key,action,...fields});

test('А4 · кабинет, офис и лист сохраняют версии. Подтверждение блокирует замену 10 на 12', async()=>{
  const fromStore = async()=>f.api('north','store/orders/current',{deliveryDate:f.date,orderVersion:await editVersion(),items:[{packagingId:1,qty:3}]},'PUT');
  await result(fromStore());
  await result(fromStore());
  const before = await order();
  assert.equal(before.history.length,1);
  assert.equal(before.history[0].source,'store');
  await result(change(10));
  await result(api('confirm',{orderId:1,version:before.version,key:'stale-order'}),409);
  const frozen = await confirm();
  assert.equal(frozen.history.length,3);
  assert.equal(frozen.lines[0].lineVersion,2);
  assert.equal(frozen.lines[0].price,150);
  await f.sheetForNorth('5,4');
  const {comparison} = await result(f.api('admin','orders/history',{date:f.date}));
  assert.equal(comparison.changes[0].deltas[0].delta,2);
  assert.ok(comparison.changes[0].reason);
  await result(f.api('admin','orders/history',{date:f.date,token:comparison.token}));
  assert.deepEqual(await f.northQty(),[10]);
  await result(change(5),409);
  await result(api('order?orderId=1',undefined,'north'),403);
});

test('А4 · отсутствие привязки, пустое значение и явный ноль не смешиваются',async()=>{
  await f.sheetForNorth('0');
  const {importOrderHistory} = await import('../src/services/order-history');
  const {sheetsPool} = await import('../src/db-sheets');
  const {rows:[initial]} = await sheetsPool.query('select rows,links from google_sheet_tabs');
  const scan = async()=> (await importOrderHistory([f.date],{preview:true})).comparison!;
  await sheetsPool.query("update google_sheet_tabs set links='[null,null,null]'::jsonb");
  const absent = await scan();
  assert.equal(absent.changes.length,0);
  assert.equal(absent.issues.length,1);
  initial.rows[2][3]='';
  await sheetsPool.query('update google_sheet_tabs set rows=$1,links=$2',[JSON.stringify(initial.rows),JSON.stringify(initial.links)]);
  assert.equal((await scan()).changes.length,0);
  initial.rows[2][3]='0';
  await sheetsPool.query('update google_sheet_tabs set rows=$1',[JSON.stringify(initial.rows)]);
  assert.deepEqual((await scan()).changes[0].proposed,[]);
  await importOrderHistory([f.date],{expected:(await scan()).token});
  assert.deepEqual(await f.northQty(),[]);
});

test('А4 · ошибка в одной из строк листа сохраняет прежнее количество всей фасовки',async()=>{
  await f.sheetForNorth('0,45');
  const {importOrderHistory} = await import('../src/services/order-history');
  const {sheetsPool} = await import('../src/db-sheets');
  const {rows:[tab]}=await sheetsPool.query('select rows,links from google_sheet_tabs');
  tab.links.push(tab.links[2]);
  for (const value of ['-1','2abc','1,2,3','#N/A','450','449,55']) {
    const rows=[...tab.rows,['Салат','кг','',value]];
    await sheetsPool.query('update google_sheet_tabs set rows=$1,links=$2',[JSON.stringify(rows),JSON.stringify(tab.links)]);
    const view=(await importOrderHistory([f.date],{preview:true})).comparison!;
    assert.equal(view.changes.length,0,value);
    assert.deepEqual(view.issues.map(i=>i.row),[4],value);
    await importOrderHistory([f.date],{expected:view.token});
    assert.deepEqual(await f.northQty(),[2],value);
  }
});

test('Б1 · сохраняется состав при 10% потерь, смене нормы, фасовки и комплекта тары',async()=>{
  await result(change(10));
  await f.pool.query('update product_nodes set loss_pct=10 where material_id=$1',[f.cabbage]);
  const p=await confirm();
  const input=request(p,{planned:10,output:10});
  await f.pool.query('update product_nodes set qty=1; update product_skus set qty_base=999; delete from product_sku_packages');
  const a=await preview(input);
  assert.equal(a.raws[0].qty,4000);
  assert.equal(a.packs.length,2);
  assert.equal(a.cost,474);
  assert.equal((await order()).lines[0].qtyBase,450);
});

test('Б1 · отсутствие комплекта требует явного подтверждения отпуска без тары',async()=>{
  await f.pool.query('delete from product_sku_packages where sku_id=1');
  const p=await order();
  const cmd={orderId:p.id,key:'no-package',version:p.version};
  await result(api('confirm',cmd),409);
  await result(api('confirm',{...cmd,withoutPackaging:[2]}),409);
  assert.equal((await order()).confirmed,false);
  await result(api('confirm',{...cmd,withoutPackaging:[1]}));
  const input=request(p);
  assert.deepEqual((await preview(input)).packs,[]);
  await produce(input);
  assert.equal((await f.pool.query("select 1 from package_movements where doc_type='pilot_batch'")).rowCount,0);
});

test('Б1 · пустой выход, масса, цикл и 100% потерь не проходят подтверждение',async()=>{
  for (const sql of ['update products set portion_qty=0','update product_skus set qty_base=0',
    'update product_nodes set loss_pct=100',
    'update product_nodes set material_id=null,sub_product_id=2 where product_id=1']) {
    const {tx} = await import('../src/db');
    const {orderPlan} = await import('../src/services/order-version');
    await assert.rejects(tx(async c=>{ await c.query(sql); return orderPlan(c,1); }),{status:409});
  }
});

test('А7 · предпросмотр без записи, изменение резерва даёт конфликт, конкурентный повтор возвращает один выпуск',async()=>{
  const p=await confirm();
  const input=request(p);
  const a=await preview(input);
  const before=await f.balances();
  assert.equal((await f.pool.query('select 1 from pilot_batches')).rowCount,0);
  await f.pool.query('update stock_lots set reserved_qty=1 where product_id=$1',[f.cabbage]);
  const stale=await result(api('produce',{...input,key:'replay-01',version:a.version}),409);
  assert.ok(stale.details.changed.includes('сырьё'));
  assert.deepEqual(await f.balances(),before);
  const {version}=await preview(input);
  const run=()=>result(api('produce',{...input,key:'replay-01',version}));
  const [first,second]=await Promise.all([run(),run()]);
  assert.deepEqual(first,second);
  await result(api('produce',{...input,output:1,key:'replay-01',version}),409);
  assert.equal((await f.pool.query('select 1 from pilot_batches')).rowCount,1);
  assert.equal((await f.balances())[0].qty,9280);
});

test('Б3 · отказ в последнем движении тары откатывает сырьё, тару, выпуск и ключ',async()=>{
  const p=await confirm();
  const input=request(p);
  const {version}=await preview(input);
  const before=await f.balances();
  await f.pool.query(`create function fail_lid() returns trigger language plpgsql as $$
    begin if (select count(*) from package_movements where doc_type='pilot_batch')=1 then
      raise exception 'последняя крышка'; end if; return new; end $$;
    create trigger fail_lid before insert on package_movements for each row execute function fail_lid()`);
  try {
    await result(api('produce',{...input,key:'bad-cover',version}),500);
    assert.deepEqual(await f.balances(),before);
    assert.equal((await f.pool.query("select 1 from package_movements where doc_type='pilot_batch'")).rowCount,0);
    assert.equal((await f.pool.query('select 1 from pilot_batches')).rowCount,0);
    assert.equal((await f.pool.query("select 1 from pilot_production_commands where command_key='bad-cover'")).rowCount,0);
  } finally {await f.pool.query('drop trigger fail_lid on package_movements; drop function fail_lid()');}
  const actual=await produce(request(p,{output:1,waste:450,packages:(await preview(input)).packs.map((b:any)=>({id:b.id,qty:2}))}),'bad-cover');
  assert.equal(actual.unitCost,88.4);
});

test('Б2–Б5 · заготовка, резерв, частичная погрузка, две точки и неизменная накладная',async()=>{
  await result(change(10));
  const p=await confirm();
  const {issueDateDocuments,loadIssuedDocuments} = await import('../src/services/order-documents');
  const {deliveryWriteoffPreview,postDeliveryWriteoff}=await import('../src/services/delivery-writeoff');
  const {rows:[lot]}=await f.pool.query('select id from stock_lots where product_id=$1',[f.cabbage]);
  const prep=await produce(request(p,{prepId:1,planned:3600,output:3600}),'prep-001');
  const afterPrep=await f.balances();
  const output=await produce(request(p,{planned:10,output:10,usePrep:[1]}));
  assert.equal((await f.balances())[0].qty,afterPrep[0].qty);
  assert.equal(output.cost,442);
  const batchId=output.batchId;
  const n=async()=> (await f.pool.query('select 1 from movements')).rowCount;
  const beforeReserve=await n();
  const a=await result(alloc('reserve',{batchId,qty:8}));
  assert.equal(await n(),beforeReserve);
  const allocationId=a.id;
  await result(alloc('reserve',{batchId,qty:3},'reserve-too-much'),409);
  await result(alloc('load',{allocationId},'early-load'),409);
  await result(alloc('pick',{allocationId}));
  await result(alloc('load',{allocationId}));
  assert.equal(await issueDateDocuments(f.date,null),1);
  assert.equal((await loadIssuedDocuments(f.date,901)).length,0);
  assert.deepEqual((await deliveryWriteoffPreview(f.date,null)).orders.map(o=>o.storeId),[902]);
  await postDeliveryWriteoff(f.date,null,null);
  const before=await f.balances();
  const stale = await result(api('ship',{orderId:1,key:'send-001',version:p.cargoVersion}),409);
  assert.deepEqual(stale.details.changed,['комплектация']);
  const version=(await order()).cargoVersion;
  const dispatch=()=>result(api('ship',{orderId:1,key:'send-001',version}));
  const sent=await dispatch();
  assert.deepEqual(await dispatch(),sent);
  assert.deepEqual(await f.balances(),before);
  const state=await order();
  assert.deepEqual([state.lines[0].shipped,state.lines[0].outstanding],[8,2]);
  assert.equal(state.allocations[0].state,'transit');
  assert.equal(state.batches.find((b:any)=>b.id===batchId).remaining,2);
  assert.equal(await issueDateDocuments(f.date,null),0);
  const docs=await loadIssuedDocuments(f.date,null);
  assert.equal(new Set(docs.map(d=>d.docNo)).size,2);
  const invoice=docs.find(d=>d.storeId===901)!;
  assert.equal(invoice.lines[0].packQty,8);
  assert.equal(invoice.lines[0].batches![0].batchId,batchId);
  const storeReport = await result(f.api('north','store/orders/report?date='+f.date+'&includeCost=true'));
  const printed = storeReport.documents[0].lines[0];
  assert.equal(printed.batches[0].batchId,batchId);
  assert.equal(printed.batches[0].qty,8);
  assert.ok(!('cost' in printed || 'costTotal' in printed || 'unitCost' in printed.batches[0]));
  const pdf=await f.api('office','orders/report/pdf?date='+f.date+'&storeId=901');
  assert.equal(pdf.status,200);
  assert.equal(Buffer.from(await pdf.arrayBuffer()).subarray(0,4).toString(),'%PDF');
  await f.pool.query("update product_skus set price=999,qty_base=120 where id=1; update products set name='Новое имя' where id=2");
  const reprint=await result(f.api('north','store/orders/report?date='+f.date+'&includeCost=true'));
  assert.deepEqual(reprint.documents[0],storeReport.documents[0]);
  const secondPdf=await f.api('office','orders/report/pdf?date='+f.date+'&storeId=901');
  assert.equal(secondPdf.status,200);
  assert.equal(Buffer.from(await secondPdf.arrayBuffer()).subarray(0,4).toString(),'%PDF');
  assert.deepEqual((await loadIssuedDocuments(f.date,901))[0],invoice);
  const trace=await result(api('trace?lotId='+lot.id));
  assert.deepEqual(trace.map((r:any)=>r.id),[prep.batchId,batchId]);
  assert.equal(trace[1].destinations[0].storeId,901);
  const back=await result(api('trace?batchId='+batchId));
  assert.equal(back[0].inputs[0].series,'C-01');
  assert.equal(back[0].inputs[0].name,'Капуста');
  assert.equal(back[0].inputs[0].unit,'г');
  assert.equal(back[1].destinations[0].docNo,invoice.docNo);
  await result(api('preview',request(p)),409);
});

test('Б2 · карантин блокирует погрузку, освобождение резерва и доступ по ролям',async()=>{
  const p=await confirm();
  const {batchId}=await produce(request(p));
  const a=await result(alloc('reserve',{batchId,qty:2}));
  const allocationId=a.id;
  const block = {batchId,orderId:1,key:'test-quarantine',action:' hold ',reason:'Осмотр'};
  await result(api('allocate',block),403);
  await result(api('allocate',block,'admin'));
  await result(alloc('pick',{allocationId}),409);
  await result(alloc('release',{allocationId}));
  const b=(await order()).batches[0];
  assert.deepEqual([b.held,b.remaining,b.available,b.reserved],[true,2,0,0]);
  await result(api('allocate',{...block,key:'test-release',action:'releaseHold'},'admin'));
  assert.equal((await order()).batches[0].available,2);
  await result(api('preview',request(p)),409);
  await result(api('trace?batchId='+batchId,undefined,'north'),403);
});

test('А7 · прежнее списание не проводит замену партии после расчёта',async()=>{
  const path='orders/delivery-writeoff';
  const get=()=>result(f.api('office',path+'/preview?date='+f.date+'&storeId=901'));
  const {version}=await get();
  const post=(v?:string)=>f.api('office',path,{date:f.date,storeId:901,version:v},'POST','old-command-01');
  await result(post(),409);
  await f.pool.query('update stock_lots set reserved_qty=500 where product_id=$1',[f.cabbage]);
  const stale = await result(post(version),409);
  assert.equal(stale.details.current[0].available,9500);
  assert.equal((await f.balances())[0].qty,10000);
  await result(post((await get()).version),201);
  await result(api('confirm',{orderId:1,key:'confirm-once',version:(await order()).version}),409);
});

test('Б3 · два разных ключа не проводят один и тот же выпуск дважды',async()=>{
  const p=await confirm();
  const input=request(p);
  const {version}=await preview(input);
  const rows=await Promise.all(['order-1001','order-1002'].map(key=>api('produce',{...input,version,key})));
  assert.deepEqual(rows.map(r=>r.status).sort(),[200,409]);
  assert.equal((await f.balances())[0].qty,9280);
  assert.equal((await f.pool.query("select 1 from package_movements where doc_type='pilot_batch'")).rowCount,2);
});

test('Б3 · неполная стоимость видна, просроченная к доставке продукция не резервируется',async()=>{
  const p=await confirm();
  const input=request(p);
  await f.pool.query('update packages set avg_cost=0 where qty>0');
  const before=await preview(input);
  assert.deepEqual([before.complete,before.cost],[false,null]);
  await result(api('produce',{...input,key:'empty-cost',version:before.version}),409);
  await f.pool.query('update packages set avg_cost=5 where qty>0');
  const {batchId}=await produce(input);
  // Партия, оформленная до проверки срока на этапе выпуска.
  await f.pool.query('update pilot_batches set expires_on=$1 where id=$2',[f.date,batchId]);
  await result(alloc('reserve',{batchId,qty:1}),409);
  assert.equal((await order()).batches[0].available,0);
});

test('Б1–Б2 · после изменения вложенной карты нельзя подменить заготовку или готовый товар старой партией',async()=>{
  const p=await confirm();
  await produce(request(p,{prepId:1,planned:1000,output:1000}),'prepare-1000');
  const made=await produce(request(p));
  await f.pool.query('update store_order_items set packaging_id=1 where order_id=2; update product_nodes set qty=1050 where product_id=1');
  const changed=await confirm(2);
  const view=await preview(request(changed,{usePrep:[1]}));
  assert.equal(view.preps[0].available,0);
  assert.equal(view.complete,false);
  assert.equal(changed.batches.length,0);
  await result(alloc('reserve',{batchId:made.batchId,qty:1},'new-recipe',2),409);
  await result(alloc('reserve',{batchId:made.batchId,qty:1},'same-recipe'));
});

test('Б2 · подходящие заготовки отбираются по сроку, карантину и месту',async()=>{
  const p=await confirm();
  const later=await produce(request(p,{prepId:1,planned:500,output:500}),'prep-later');
  const first=await produce(request(p,{prepId:1,planned:300,output:300,expiresOn:f.date}),'prep-first');
  const input=request(p,{usePrep:[1]});
  const original=await preview(input);
  assert.deepEqual(original.preps[0].takes.map((r:any)=>[r.batchId,r.qty]),[[first.batchId,300],[later.batchId,420]]);
  const hold={orderId:1,action:'hold',batchId:first.batchId,key:'hold-first',reason:'контроль'};
  await result(api('allocate',hold,'admin'));
  await result(api('produce',{...input,key:'hold-replay',version:original.version}),409);
  assert.equal((await preview(input)).preps[0].available,500);
  await f.pool.query("update pilot_batches set location_code='other' where id=$1",[later.batchId]);
  assert.equal((await preview(input)).preps[0].available,0);
  await result(api('allocate',{...hold,action:'releaseHold',key:'hold-done'},'admin'));
  assert.equal((await preview(input)).preps[0].available,300);
});

test('Б2 · две точки конкурируют за последнюю партию, поиск по серии видит обе точки',async()=>{
  await f.pool.query('update store_order_items set packaging_id=1 where order_id=2');
  const p=await confirm();
  await confirm(2);
  const {batchId}=await produce(request(p));
  const attempts=await Promise.all([1,2].map(id=>alloc('reserve',{batchId,qty:2},'two-stores-'+id,id)));
  assert.deepEqual(attempts.map(x=>x.status).sort(),[200,409]);
  const winner=attempts.findIndex(r=>r.ok);
  const allocationId=(await attempts[winner].json()).id;
  await result(alloc('release',{allocationId},'release-02',winner+1));
  for (const id of [1,2]) await result(alloc('reserve',{batchId,qty:1},'reserve-01-'+id,id));
  const row=(await order()).batches[0];
  assert.deepEqual([row.remaining,row.reserved,row.available],[2,2,0]);
  const {rows:[lot]}=await f.pool.query('select id from stock_lots where product_id=$1',[f.cabbage]);
  const [origin]=await result(api('trace?lotId='+lot.id));
  assert.deepEqual(origin.destinations.map((r:any)=>r.storeId),[901,902]);
});

test('Б1 · смена цены требует нового подтверждения, смена единицы сырья блокирует расход',async()=>{
  const initial=await order();
  await f.pool.query('update product_skus set price=175 where id=1');
  const stale=await result(api('confirm',{orderId:1,version:initial.version,key:'price-before'}),409);
  assert.equal(stale.details.current.lines[0].price,175);
  const p=await confirm();
  const input=request(p);
  const {version}=await preview(input);
  const before=await f.balances();
  await f.pool.query("update materials set unit_id=(select id from units where code='шт') where id=$1",[f.cabbage]);
  const conflict=await result(api('produce',{...input,version,key:'change-unit'}),409);
  assert.match(conflict.error,/единица сырья/);
  assert.deepEqual(await f.balances(),before);
});

test('А5 · подтверждение фиксирует цену и вес в архиве до отгрузки',async()=>{
  await confirm();
  await f.pool.query('update product_skus set price=99, qty_base=100 where id=1');
  const archive = await result(f.api('office','orders/archive'));
  const north=archive.orders.find((o:any)=>o.storeId===901);
  assert.equal(north.total,300);
  assert.equal(north.issued,false);
});
