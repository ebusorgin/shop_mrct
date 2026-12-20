import { test } from 'node:test';
import assert from 'node:assert/strict';
import type { Page } from 'playwright-core';
import { api, store103Fixture } from './store103.fixture';

type Item={packagingId:number;qty:number};
type Raw={id:number;qty:number;stockQty:number;available:number;enough:boolean};
type Need={id:number;qty:number;stockQty:number};
type Line={packagingId:number;packQty:number;price:number;recipe:{packages:number[]}};
const button=(page:Page,name:string)=>page.getByRole('button',{name,exact:true});
const sum=(items:number[])=>items.reduce((a,b)=>a+b,0);
const sortItems=(items:Item[])=>items.map(({packagingId,qty})=>({packagingId,qty})).sort((a,b)=>a.packagingId-b.packagingId);
const historical=42709;
const discrepancy=process.argv.includes('--short');

test('Магазин 103 · '+(discrepancy?'недостача и решение офиса':'полная приёмка')+' в двух сессиях Chrome',async t=>{
  const {pool,store,office,origin,errors}=await store103Fixture(t);
  const query=async(sql:string,params:unknown[]=[])=>(await pool.query(sql,params)).rows;
  const original=()=>query(`select d.id,d.doc_no,md5(to_jsonb(d)::text) as hash from order_documents d
    where d.store_id=103 and d.order_id=$1`,[historical]);
  const before=await original();
  assert.equal(Number(before[0].doc_no),915);
  const items:Item[]=await query(`select packaging_id as "packagingId",qty::int from store_order_items
      where order_id=$1 order by packaging_id`,[historical]);
  assert.equal(items.length,28);
  assert.equal(sum(items.map(i=>i.qty)),286);
  const historicalLines=await query(`select (l->>'packagingId')::int as "packagingId",(l->>'packQty')::int as qty
    from order_documents d cross join lateral jsonb_array_elements(d.lines) l
    where d.store_id=103 and d.order_id=$1 order by 1`,[historical]);
  assert.deepEqual(historicalLines,items);
  const {deliveryDate:date,today,order}=await api(store,'store/orders/current');
  assert.ok(date && !order,'На ближайшую дату уже есть заказ или окно закрыто');
  const [{expiry}]=await query("select ($1::date+2)::text expiry",[date]);
  const summary=async()=>query(`select
      (select count(*) from pilot_batches) batches,(select count(*) from movements) movements,
      (select count(*) from order_documents) documents,(select count(*) from stock_lots) lots,
      (select count(*) from pilot_allocations) allocations,(select count(*) from pilot_store_receipts) receipts`);
  const baseline=await summary();
  assert.equal(+baseline[0].lots,0);
  assert.equal(+baseline[0].batches,0);
  console.log('Источник',historical,'дата прогона',today,'доставка',date,'тестовый срок',expiry);
  const catalog:{id:number;name:string}[]=await api(store,'store/order-catalog');
  await store.goto(origin+'/store/orders?date='+date);
  await store.locator('#order-comment').fill('Локальная проверка 103');
  for (const {packagingId,qty} of items) {
    const sku=catalog.find(c=>c.id===packagingId);
    assert.ok(sku,'Недоступна фасовка '+packagingId);
    const add=button(store,'Добавить упаковку: '+sku.name);
    await add.click();
    if (qty>1) await add.evaluate((el,n)=>{for(let i=1;i<n;i++) (el as HTMLButtonElement).click();},qty);
  }
  const [put]=await Promise.all([
    store.waitForResponse(r=>r.request().method()==='PUT' && r.url().endsWith('/api/store/orders/current')),
    button(store,'Оформить заказ').click()
  ]);
  assert.equal(put.status(),200);
  const {order:saved}=await put.json();
  const orderId:number=saved.id;
  assert.notEqual(orderId,historical);
  assert.deepEqual(sortItems(saved.items),items);
  const plan=()=>api(office,'production/order?orderId='+orderId);
  const get=(path:string)=>api(office,'production/'+path);
  const post=(path:string,data:object,code=200)=>api(office,'production/'+path,{orderId,...data},code);
  const openOffice=async()=>{
    await office.goto(origin+'/production?date='+date);
    const select=office.locator('fieldset select').first();
    const option=select.locator('option').filter({hasText:'№'+orderId+' ·'});
    await option.waitFor({state:'attached'});
    if(!await office.getByRole('heading',{name:new RegExp('заказ №'+orderId+'$')}).count())
      await select.selectOption((await option.getAttribute('value'))!);
    await office.getByRole('heading',{name:new RegExp('заказ №'+orderId+'$')}).waitFor();
  };
  const initial=await plan();
  assert.equal(initial.storeId,103);
  const lines:Line[]=initial.lines;
  assert.deepEqual(lines.map(l=>({packagingId:l.packagingId,qty:l.packQty})),items);
  assert.ok(lines.every(l=>!l.recipe.packages.length));
  await post('confirm',{key:'confirm-no-consent',version:initial.version},409);
  await openOffice();
  const confirm=button(office,'Подтвердить для выпуска');
  assert.ok(await confirm.isDisabled());
  const checkboxes=office.getByLabel(/Подтверждаю отпуск без тары/);
  assert.equal(await checkboxes.count(),items.length);
  for(const box of await checkboxes.all()) await box.check();
  await confirm.click();
  await office.getByText(/Подтверждён · версия/).waitFor();
  const locked=await plan();
  assert.ok(locked.confirmed);
  await api(store,'store/orders/current',{deliveryDate:date,items,orderVersion:saved.orderVersion},409,'PUT');
  await api(store,'production/order?orderId='+orderId,undefined,403);
  const input=(i:Item)=>({skuId:i.packagingId,planned:i.qty,output:i.qty,expiresOn:expiry});
  const need=new Map<number,Need>();
  let ingredients=0;
  for(const item of items) {
    const calculation=await post('preview',input(item));
    assert.equal(calculation.complete,false);
    assert.equal(calculation.cost,null);
    for(const raw of calculation.raws as Raw[]) {
      ingredients++;
      assert.equal(raw.available,0);
      const prev=need.get(raw.id)?.qty??0;
      need.set(raw.id,{id:raw.id,qty:Number((prev+raw.qty).toFixed(9)),stockQty:raw.stockQty});
    }
    await post('produce',{...input(item),version:calculation.version,key:'no-lots-'+item.packagingId},409);
  }
  await office.getByLabel('Годен до').fill(expiry);
  await button(office,'Рассчитать расход').click();
  await button(office,'Провести выпуск').waitFor();
  assert.ok(await button(office,'Провести выпуск').isDisabled());
  assert.deepEqual(await summary(),baseline);
  const needs=[...need.values()];
  // Независимая проверка по исходным техкартам с вложенными рецептами и потерями.
  const theoretical=await query(`with recursive cards(id,amount,path) as (
    select k.product_id,i.qty::numeric*k.qty_base,array[k.product_id] from store_order_items i
    join product_skus k on k.id=i.packaging_id where i.order_id=$1
    union all
    select n.sub_product_id,c.amount/p.portion_qty*n.qty/(1-n.loss_pct::numeric/100),c.path||n.sub_product_id
    from cards c join products p on p.id=c.id join product_nodes n on n.product_id=c.id
    where n.sub_product_id is not null and not n.sub_product_id=any(c.path)
  ) select n.material_id as id,sum(c.amount/p.portion_qty*n.qty/(1-n.loss_pct::numeric/100))::float8 qty
    from cards c join products p on p.id=c.id join product_nodes n on n.product_id=c.id
    where n.material_id is not null group by n.material_id`,[historical]);
  assert.equal(theoretical.length,need.size);
  for(const r of theoretical) assert.ok(Math.abs(r.qty-need.get(r.id)!.qty)<1e-6,'Норма сырья №'+r.id);
  console.log('Заказ',orderId,'защита 28/28, потребности',ingredients,'материалов',needs.length,
    'есть остаток',needs.filter(n=>n.stockQty>0).length,'не хватает',needs.filter(n=>n.stockQty<n.qty).length);

  // Только в одноразовой копии. Эти серии и сроки нужны для теста и не подтверждают реальные остатки.
  const materials=await query('select m.id,m.unit_id,coalesce(s.avg_cost,0)::float8 price from materials m left join stock s on s.product_id=m.id');
  const shortage=[];
  for(const n of needs) {
    const m=materials.find(x=>x.id===n.id)!;
    if (n.stockQty>0) {
      const count=await api(office,'stock/counts',{productId:n.id});
      assert.equal(count.qty,n.stockQty);
      await api(office,'stock/opening',{countId:count.id,reason:'Модель 103. Без физического пересчёта.',
        parts:[{qty:count.qty,price:m.price,receivedOn:today,expiresOn:expiry,supplierBatch:'LOCAL-OPEN-'+n.id}]});
    }
    if (n.qty>n.stockQty) {
      // Целые единицы с округлением вверх. Если закупочной цены нет, используем условную.
      shortage.push({productId:n.id,unitId:m.unit_id,qty:Math.ceil(n.qty-n.stockQty),price:m.price||1,
        receivedOn:today,expiresOn:expiry,supplierBatch:'LOCAL-BILL-'+n.id});
    }
  }
  const {id:waybill}=await api(office,'waybills',{number:'LOCAL-103',supplier:'Тестовый приход 103',docDate:today,items:shortage},201);
  console.log('Временная накладная',waybill,'строк',shortage.length,'из них с условной ценой',
    shortage.filter(row=>!materials.find(m=>m.id===row.productId)?.price).length);
  const supplied=await post('preview',input(items[0]));
  assert.equal(supplied.complete,true);
  await post('preview',{...input(items[0]),expiresOn:date},409);
  const countBefore=await summary();
  const command=async(path:string,label:string)=>{
    const [res]=await Promise.all([office.waitForResponse(r=>r.url().endsWith('/api/production/'+path) && r.request().method()==='POST'),
      button(office,label).click()]);
    const data=await res.json();
    assert.equal(res.status(),200,label+' '+(data.error||''));
    await office.locator('fieldset:enabled').first().waitFor();
    return {data,request:res.request().postDataJSON()};
  };
  await openOffice();
  const batches=new Map<number,number>();
  for(const [idx,i] of items.entries()) {
    const row=office.locator('fieldset section.panel').first().locator('div.line').nth(idx);
    if (await row.getByRole('button',{name:'Выбрать',exact:true}).count())
      await row.getByRole('button',{name:'Выбрать',exact:true}).click();
    await office.getByLabel('Годен до').fill(expiry);
    const calc=await command('preview','Рассчитать расход');
    assert.equal(calc.data.skuId,i.packagingId);
    assert.equal(calc.data.planned,i.qty);
    assert.ok(calc.data.complete,'Не хватает сырья для фасовки '+i.packagingId);
    const produced=await command('produce','Провести выпуск');
    const batch=produced.data.batchId;
    batches.set(batch,i.packagingId);
    if (idx===0) assert.deepEqual(await post('produce',produced.request),produced.data);
    await office.getByLabel('Резерв, уп.').fill(String(i.qty));
    const reserve=await command('allocate','В резерв');
    assert.equal(reserve.request.batchId,batch);
    assert.equal(reserve.data.state,'reserved');
    if (idx===0) {
      await post('allocate',{action:'reserve',batchId:batch,qty:1,key:'over-reserve'},409);
      await post('allocate',{action:'load',allocationId:reserve.data.id,key:'skip-picking'},409);
    }
    assert.equal((await command('allocate','Собрать')).data.state,'picked');
    assert.equal((await command('allocate','Погрузить')).data.state,'loaded');
    if ((idx+1)%7===0) console.log('Выпущено и погружено',idx+1,'из',items.length);
  }
  assert.equal(batches.size,28);
  const stockCheck=await query(`select s.product_id from stock s where s.product_id=any($1) and
    (s.qty<>(select sum(l.qty_left) from stock_lots l where l.status='active' and l.product_id=s.product_id)
    or s.qty<>(select sum(m.qty) from movements m where m.product_id=s.product_id) or s.qty<0)`,[needs.map(n=>n.id)]);
  assert.deepEqual(stockCheck,[]);
  const consumed=await query(`select product_id id,-sum(qty)::float8 qty from movements
    where doc_type='pilot_batch' group by product_id order by product_id`);
  assert.equal(consumed.length,needs.length);
  for(const n of needs) assert.equal(consumed.find(r=>r.id===n.id)?.qty,n.qty,'Списано по материалу '+n.id);
  const costs=await query(`select b.id from pilot_batches b join pilot_batch_inputs i on i.batch_id=b.id
    group by b.id having abs(sum(i.qty*i.unit_cost)-b.cost)>0.00000001 or b.cost<=0 or b.reserved<>b.qty or b.remaining<>b.qty`);
  assert.deepEqual(costs,[]);
  const shipment=await command('ship','Отправить и выписать накладную');
  await office.getByRole('link',{name:'Открыть накладную'}).waitFor();
  assert.deepEqual(await post('ship',shipment.request),shipment.data);
  await post('ship',{...shipment.request,key:'second-shipment'},409);
  const shipped=await summary();
  assert.equal(+shipped[0].documents,+countBefore[0].documents+1);
  // Одна строка рецепта может израсходовать несколько партий.
  const [usage]=await query(`select count(*)::int entries,count(distinct (i.batch_id,l.product_id))::int pairs
    from pilot_batch_inputs i join stock_lots l on l.id=i.lot_id`);
  assert.equal(usage.pairs,ingredients);
  assert.equal(+shipped[0].movements,+countBefore[0].movements+usage.entries);
  assert.deepEqual(await query(`with inputs as (
      select i.batch_id,i.lot_id,l.product_id,i.qty,i.unit_cost from pilot_batch_inputs i join stock_lots l on i.lot_id=l.id
    ), journal as (
      select doc_id,lot_id,product_id,-qty,unit_cost from movements where doc_type='pilot_batch'
    )
    (table inputs except all table journal) union all (table journal except all table inputs)`),[]);
  console.log('Строк расхода',usage.pairs,'движений по партиям',usage.entries);
  assert.equal(+shipped[0].allocations,items.length);
  assert.deepEqual(await query('select id from pilot_batches where remaining<>0 or reserved<>0'),[]);
  const report=async()=>{
    const {documents}=await api(store,'store/orders/report?date='+date);
    assert.equal(documents.length,1);
    const doc=documents[0];
    assert.equal(doc.storeId,103);
    assert.equal(doc.orderId,orderId);
    assert.equal(doc.number,shipment.data.docYear+'-'+shipment.data.docNo);
    assert.equal(doc.lines.length,items.length);
    for (const item of items) {
      const l=doc.lines.find((x:Line)=>x.packagingId===item.packagingId);
      assert.equal(l.packQty,item.qty);
      assert.equal(l.price,lines.find(x=>x.packagingId===item.packagingId)?.price);
      assert.equal(l.batches.length,1);
      assert.equal(l.batches[0].qty,item.qty);
      assert.equal(l.batches[0].expiresOn,expiry);
      assert.equal(batches.get(l.batches[0].batchId),item.packagingId);
      assert.equal(l.cost,undefined);
    }
    return doc;
  };
  const doc=await report();
  const pdf=await store.evaluate(async date=>{
    const res=await fetch('/api/store/orders/report/pdf?date='+date);
    return new TextDecoder().decode((await res.arrayBuffer()).slice(0,5));
  },date);
  assert.equal(pdf,'%PDF-');
  console.log('Документ',doc.number,'строк',doc.lines.length,'масса, кг',doc.weightKg,'сумма с НДС',doc.gross);
  const balances=async()=>query(`select a.id,a.qty,h.* from pilot_store_balances h join pilot_allocations a on a.id=h.allocation_id
    where h.store_id=103 order by a.id`);
  const outbound=await balances();
  assert.equal(outbound.length,items.length);
  for(const row of outbound) assert.deepEqual([row.in_transit,row.available],[row.qty,0]);


  const expected=286-Number(discrepancy);
  const pending=await api(store,'receipts');
  assert.equal(pending.length,items.length);
  assert.ok(pending.every((r:{storeId:number;received:string|null;number:string})=>
      r.storeId===103 && r.number===doc.number && !r.received));
  assert.deepEqual(await api(office,'receipts'),[]);
  await store.setViewportSize({width:390,height:844});
  await store.goto(origin+'/store');
  const panel=store.locator('app-store-receipts');
  const first=outbound.find(r=>r.qty>1)!;
  for(const row of outbound){
    const item=panel.locator('article').filter({hasText:new RegExp('партия №'+row.batch_id+'(?![0-9])')});
    await item.getByRole('button',{name:'Начать приёмку'}).click();
    const accepted=item.getByLabel('Принято',{exact:true});
    assert.equal(await accepted.inputValue(),String(row.qty));
    const save=item.getByRole('button',{name:'Провести приёмку'});
    const short=discrepancy && first.id===row.id;
    if(short){
      await accepted.fill(String(row.qty-1));
      assert.ok(await save.isDisabled());
      await item.getByLabel('Причина расхождения').fill('Локальная проверка 103. Нет одной упаковки');
    }
    const [r]=await Promise.all([store.waitForResponse(res=>res.url().endsWith('/api/receipts') &&
      res.request().method()==='POST'),save.click()]);
    assert.equal(r.status(),200);
    const body=r.request().postDataJSON();
    assert.equal(body.id,row.id);
    const qty=row.qty-Number(short);
    await item.getByText('Принято '+qty+' · Доступно '+qty+' · Карантин 0',{exact:true}).waitFor();
    if(row.id===first.id){
      assert.deepEqual(await api(store,'receipts',body),await r.json());
      await api(store,'receipts',{...body,key:'second-receive'},409);
      await api(office,'receipts',body,403);
    }
  }
  await store.reload();
  await panel.getByText(/Принято /).first().waitFor();
  const all=await balances();
  for(const r of all){
    assert.equal(r.in_transit,0);
    assert.equal(r.accepted,r.available);
    assert.equal(r.qty,r.accepted+r.unresolved+r.shortage+r.quarantined+r.returned);
    assert.equal(r.unresolved,Number(discrepancy && r.id===first.id));
  }
  assert.equal(sum(all.map(r=>r.available)),expected);
  assert.equal(all.length,items.length);
  const queue=await api(office,'receipts');
  assert.equal(queue.length,Number(discrepancy));
  if(discrepancy){
    assert.deepEqual([queue[0].id,queue[0].storeId,queue[0].unresolved],[first.id,103,1]);
    await api(store,'receipts/resolve',{id:first.id,key:'store-denied',decision:'shortage',reason:'проверка'},403);
    await office.getByText('Приёмка магазинами · все точки').click();
    await button(office,'Обновить поставки').click();
    await button(office,'Разобрать').click();
    await office.getByLabel('Основание решения').fill('Локальная сверка точки 103');
    await button(office,'Подтвердить решение').click();
    await office.getByText('Открытых расхождений нет').waitFor();
    await store.reload();
    await panel.getByText(/Подтверждено офисом.*Недостача 1/).waitFor();
    const resolved=await balances();
    assert.equal(sum(resolved.map(r=>r.shortage)),1);
    assert.equal(sum(resolved.map(r=>r.available)),expected);
    assert.equal(sum(resolved.map(r=>r.unresolved)),0);
  }
  assert.deepEqual(await report(),doc);
  const archive=await api(store,'store/orders/archive');
  const archived=archive.orders.find((o:{id:number})=>o.id===orderId);
  assert.deepEqual([archived.issued,archived.confirmed,archived.packages,archived.positions,archived.total],
    [true,true,286,items.length,doc.net]);
  const stats=await api(office,'reports/statistics?from='+date+'&to='+date+'&storeId=103&issuedOnly=1');
  assert.equal(stats.totals.packages,286);
  assert.equal(stats.totals.revenue,doc.net);
  const [audit]=await query(`select count(*) filter(where title='Приёмка в магазине' and user_login='store901')::int received,
    count(*) filter(where title='Разбор приёмки' and user_login='pilot-admin')::int decided
    from audit_log where entity='store_order' and entity_id=$1`,[String(orderId)]);
  assert.deepEqual(audit,{received:28,decided:Number(discrepancy)});
  const final=await summary();
  assert.deepEqual(final,[{...shipped[0],receipts:String(items.length)}]);
  const after=await plan();
  assert.ok(after.batches.every((b:{transit:number})=>b.transit===0));
  assert.ok(after.lines.every((l:{outstanding:number;toProduce:number})=>!l.outstanding&&!l.toProduce));
  const usedLots=new Set<number>();
  for (const [batch,sku] of batches) {
    const [trail]=await get('trace?batchId='+batch);
    assert.equal(trail.skuId,sku);
    assert.equal(trail.destinations.length,1);
    assert.equal(trail.destinations[0].storeId,103);
    assert.equal(trail.destinations[0].docNo,shipment.data.docNo);
    assert.equal(trail.destinations[0].qty,items.find(i=>i.packagingId===sku)!.qty);
    for (const raw of trail.inputs) {
      assert.ok(raw.lotId && raw.qty>0 && raw.cost>0);
      usedLots.add(raw.lotId);
    }
  }
  for(const lot of usedLots){
    const trace=await get('trace?lotId='+lot);
    const targets=await query('select distinct batch_id from pilot_batch_inputs where lot_id=$1 order by 1',[lot]);
    assert.deepEqual(trace.map((b:{id:number})=>b.id),targets.map(r=>r.batch_id));
    assert.ok(trace.every((b:{destinations:{storeId:number}[]})=>b.destinations[0].storeId===103));
  }
  console.log('Принято и доступно',expected,'недостача',Number(discrepancy),'в пути 0, прослежено партий сырья',usedLots.size);

  assert.deepEqual(await original(),before);
  assert.deepEqual(errors,[]);
});
