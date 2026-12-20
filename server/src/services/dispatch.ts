import type { PoolClient } from 'pg';
import { ApiError, reqInt, reqStr } from '../http';
import type { AuthUser } from './auth';
import { issueOrderTx, type IssuedLine } from './order-documents';
import { reportQuantity } from './order-report-units';
import { productionSettings } from './settings';
import { checkVersion, command, deliveryWindowSql, positive, type Input } from './production';
import { fingerprint, formulaKey, type Plan } from './order-version';
import { recordMovement } from './finished-movements';

async function ensureNotSent(c:PoolClient,p:Plan) {
  if ((await c.query('select 1 from order_documents where store_id=$1 and delivery_date=$2',[p.storeId,p.date])).rowCount)
    throw new ApiError(409,'Отгрузка уже оформлена. Состав накладной зафиксирован');
}

export async function allocations(c:PoolClient,p:Plan) {
  const {rows} = await c.query(`select a.id,a.batch_id as "batchId",b.sku_id as "skuId",a.qty,a.state,
      b.expires_on::text as "expiresOn", b.held, (b.cost/b.qty)::float8 as "unitCost",d.doc_no as "docNo",
      b.location_code='central' and ${deliveryWindowSql('$2')} as valid
    from pilot_allocations a join pilot_batches b on a.batch_id=b.id
    left join order_documents d on d.id=a.document_id
    where a.version_id=$1 and a.state<>'released' order by a.id`,[p.versionId,p.date]);
  return rows;
}

// Вызывать после блокировки партий. При ожидании блокировки могла наступить полночь.
async function assertDeliveryWindow(c:PoolClient,ids:number[],date:string) {
  const invalid=await c.query(`select 1 from pilot_batches b where b.id=any($1::int[]) and
    (b.location_code<>'central' or b.held or not (${deliveryWindowSql('$2')})) limit 1`,[ids,date]);
  if (invalid.rowCount) throw new ApiError(409,'Проверьте склад, карантин, дату выпуска и срок партии на день доставки');
}

export function allocate(input:Input,actor:AuthUser) {
  const op = reqStr(input,'action');
  if (!['hold','releaseHold','reserve','release','pick','load'].includes(op)) throw new ApiError(400,'Неизвестное действие');
  if ((op==='hold'||op==='releaseHold') && !actor.isAdmin) throw new ApiError(403,'Карантин доступен только администратору');
  const key = reqStr(input,'key');
  return command(input,actor,op,async(c,p)=>{
    if (op==='hold' || op==='releaseHold') {
      const reason = reqStr(input,'reason');
      const id = reqInt(input,'batchId');
      const {rows:[updated]} = await c.query(`update pilot_batches set held=$3 where id=$1 and version_id=$2
        and remaining>0 and held<>$3 returning remaining::float8 as remaining`,[id,p.versionId,op==='hold']);
      if (!updated) throw new ApiError(409,'Нет открытой партии или состояние уже изменилось');
      const remaining = Number(updated.remaining);
      if (remaining>0) await recordMovement(c,{
        batchId:id, kind:op==='hold' ? 'hold' : 'release', qty:remaining, location:'central',
        reasonCode:'other', reason, commandKey:key, actorId:actor.id,
        details:{ global:true, orderId:p.id, versionId:p.versionId },
      });
      return {batchId:id,held:op==='hold',reason};
    }
    await ensureNotSent(c,p);
    if (op==='reserve') {
      const qty = positive(reqInt(input,'qty'),true);
      const id = reqInt(input,'batchId');
      const {rows:[b]} = await c.query(`select id,sku_id,product_id,formula_key from pilot_batches
        where id=$1 and remaining-reserved-frozen >= $2 and sku_id is not null for update`,[id,qty]);
      if (!b) throw new ApiError(409,'Недостаточно доступного остатка готовой продукции');
      await assertDeliveryWindow(c,[id],p.date);
      const line = p.lines.find(l=>l.packagingId===b.sku_id && l.nodeId===b.product_id);
      if (!line) throw new ApiError(409,'В заказе нет такой фасовки');
      if (b.formula_key!==formulaKey(line)) throw new ApiError(409,'Техкарта, вес или комплект тары отличаются от заказа');
      const used = (await allocations(c,p)).filter(a=>a.skuId===b.sku_id).reduce((s,a)=>s+a.qty,0);
      if (used+qty>line.packQty) throw new ApiError(409,'Резерв превышает подтверждённый заказ');
      await c.query('update pilot_batches set reserved=reserved+$2 where id=$1',[id,qty]);
      const {rows:[a]} = await c.query(`insert into pilot_allocations(version_id,batch_id,qty,state)
        values($1,$2,$3,'reserved') returning id,state`,[p.versionId,id,qty]);
      await recordMovement(c,{ batchId:id, kind:'reserve', qty, location:'central', allocationId:a.id,
        commandKey:key, actorId:actor.id, details:{ orderId:p.id, versionId:p.versionId } });
      return a;
    }
    const id = reqInt(input,'allocationId');
    const {rows:[a]} = await c.query(`select a.*
      from pilot_allocations a join pilot_batches b on b.id=a.batch_id where a.id=$1 and a.version_id=$2 for update`,
      [id,p.versionId]);
    if (!a || ['transit','released'].includes(a.state)) throw new ApiError(409,'Резерв закрыт или принадлежит другому заказу');
    let state:string;
    if (op==='release') {
      await c.query('update pilot_batches set reserved=reserved-$2 where id=$1',[a.batch_id,a.qty]);
      state='released';
      await recordMovement(c,{ batchId:a.batch_id, kind:'unreserve', qty:a.qty, location:'central',
        allocationId:a.id, commandKey:key, actorId:actor.id, details:{ orderId:p.id } });
    } else {
      await assertDeliveryWindow(c,[a.batch_id],p.date);
      if (op==='pick' && a.state==='reserved') state='picked';
      else if (op==='load' && a.state==='picked') state='loaded';
      else throw new ApiError(409,'Нарушен порядок комплектации');
    }
    await c.query('update pilot_allocations set state=$2 where id=$1',[id,state]);
    return {id,state};
  });
}

export function ship(input:Input,actor:AuthUser) {
  const key = reqStr(input,'key');
  return command(input,actor,'ship',async(c,p)=>{
    await ensureNotSent(c,p);
    await c.query(`select b.id from pilot_batches b join pilot_allocations a on a.batch_id=b.id
      where a.version_id=$1 and a.state<>'released' order by b.id for update of b,a`,[p.versionId]);
    const cargo = await allocations(c,p);
    checkVersion(input.version,{комплектация:fingerprint(cargo)},cargo);
    if (!cargo.length || cargo.some(a=>a.held || !a.valid || a.state!=='loaded'))
      throw new ApiError(409,'Погрузите доступные партии и снимите неиспользованные резервы');
    const lines:IssuedLine[]=[];
    for (const l of p.lines) {
      const selected = cargo.filter(a=>a.skuId===l.packagingId);
      if (!selected.length) continue;
      const packQty = selected.reduce((s,a)=>s+a.qty,0);
      const basis = reportQuantity(packQty,l.qtyBase,l.priceBasis,l.dimension).qty;
      if (packQty>l.packQty || !(basis>0)) throw new ApiError(409,'Количество отгрузки не согласовано');
      const {recipe,origin,lineVersion,priceSource,sourceUnit,rounding,...frozen} = l;
      lines.push({...frozen,packQty,cost:selected.reduce((s,a)=>s+a.qty*a.unitCost,0)/basis,
        batches:selected.map(({batchId,qty,expiresOn})=>({batchId,qty,expiresOn}))});
    }
    if (!lines.length) throw new ApiError(409,'Пустая отгрузка');
    const prod = await productionSettings(c);
    const supplier = {name:prod.name,address:prod.siteAddress||prod.address,pib:prod.pib,mbr:prod.mb,account:prod.accounts[0]??''};
    const issued = await issueOrderTx(c,{deliveryDate:p.date,storeId:p.storeId,supplier,vatRate:20,actor},lines);
    if (!issued) throw new ApiError(409,'Не удалось выписать документ');
    // Нумерация могла ждать другую отгрузку. При смене срока откатится и номер.
    await assertDeliveryWindow(c,cargo.map(a=>a.batchId),p.date);
    const {rows:[doc]} = await c.query(`select id::float8 id,doc_no as "docNo",doc_year as "docYear"
      from order_documents where order_id=$1`,[p.id]);
    for (const a of cargo) {
      await c.query('update pilot_batches set remaining=remaining-$2,reserved=reserved-$2 where id=$1',[a.batchId,a.qty]);
      await c.query("update pilot_allocations set state='transit',document_id=$2 where id=$1",[a.id,doc.id]);
      await recordMovement(c,{ batchId:a.batchId, kind:'ship', qty:a.qty, location:'transit',
        storeId:p.storeId, allocationId:a.id, commandKey:key, actorId:actor.id,
        details:{ orderId:p.id, docId:doc.id, docNo:doc.docNo, docYear:doc.docYear, deliveryDate:p.date } });
    }
    return {...doc,lines};
  });
}

// Серия поставщика может поступить несколькими накладными. Определяем её по
// исходной партии на сервере, включая уже израсходованные поступления.
export async function traceSeries(c:PoolClient,lotId:number) {
  const {rows:[source]} = await c.query(`select l.product_id as "productId",m.name,u.code as unit,
      nullif(btrim(l.supplier_batch),'') as series, nullif(btrim(w.supplier),'') as supplier,
      nullif(btrim(w.supplier_pib),'') as pib
    from stock_lots l join materials m on m.id=l.product_id join units u on u.id=m.unit_id
    left join waybills w on l.doc_type='waybill' and w.id=l.doc_id
    where l.id=$1`,[lotId]);
  if (!source) throw new ApiError(404,'Исходная партия не найдена');
  if (!source.series || (!source.pib && !source.supplier))
    throw new ApiError(409,'Для поиска всей серии нужны поставщик и маркировка партии');
  const {rows:lots} = await c.query(`select l.id::float8 id,w.number,l.received_on::text as "receivedOn",
      l.qty_left::float8 remaining,l.held,l.expires_on::text as "expiresOn"
    from stock_lots l join waybills w on l.doc_type='waybill' and w.id=l.doc_id
    where l.product_id=$1 and btrim(l.supplier_batch)=$2 and l.status='active' and w.status='posted'
      and case when $3::text is not null then btrim(w.supplier_pib)=$3
               else nullif(btrim(w.supplier_pib),'') is null and lower(btrim(w.supplier))=lower($4) end
    order by l.received_on,l.id`,[source.productId,source.series,source.pib,source.supplier]);
  return {...source,lots,batches:await trace(c,lots.map(l=>l.id),null)};
}

// Обе стороны цепочки строятся по фактическим входам, независимо от текущих рецептур.
export async function trace(c:PoolClient,lotIds:number[]|null,batchId:number|null) {
  if (!!lotIds===!!batchId) throw new ApiError(400,'Выберите входную или выходную партию');
  const {rows} = await c.query(`with recursive chain(id) as (
      select id from pilot_batches where id=$2 or id in (select batch_id from pilot_batch_inputs where lot_id=any($1::bigint[]))
      union
      select case when $1::bigint[] is null then i.prep_id else i.batch_id end
      from chain x join pilot_batch_inputs i on
        (case when $1::bigint[] is null then i.batch_id else i.prep_id end)=x.id where i.prep_id is not null
    )
    select b.id,b.product_id as "productId",b.sku_id as "skuId",b.produced_on::text as "producedOn",
      b.expires_on::text as "expiresOn",b.qty::float8,b.facts->>'name' as name,b.facts->>'unit' as unit,
      coalesce((select jsonb_agg(jsonb_build_object('lotId',i.lot_id,'prepId',i.prep_id,'packageId',i.package_id,
        'qty',i.qty,'cost',i.qty*i.unit_cost,'series',l.supplier_batch,'receiptId',l.doc_id,'source',l.doc_type,
        'receivedOn',l.received_on,'expiresOn',l.expires_on,'name',item->>'name','unit',item->>'unit') order by i.id)
        from pilot_batch_inputs i left join stock_lots l on i.lot_id=l.id
        left join pilot_batches prep on prep.id=i.prep_id
        left join lateral jsonb_array_elements(case when i.lot_id is not null then b.facts->'raws'
          when i.prep_id is not null then b.facts->'preps' else b.facts->'packs' end) item
          on (item->>'id')::int=coalesce(l.product_id,prep.product_id,i.package_id)
        where i.batch_id=b.id),'[]') inputs,
      coalesce((select jsonb_agg(jsonb_build_object('storeId',o.store_id,'storeName',s.name,'qty',a.qty,'state',a.state,
          'documentId',a.document_id,'docNo',d.doc_no,'date',o.delivery_date) order by a.id)
        from pilot_allocations a join pilot_order_versions v on v.id=a.version_id join store_orders o on o.id=v.order_id
        join stores s on s.id=o.store_id left join order_documents d on d.id=a.document_id
        where a.batch_id=b.id and a.state<>'released'),'[]') destinations
    from chain x join pilot_batches b on b.id=x.id order by b.id`,[lotIds,batchId]);
  return rows;
}
