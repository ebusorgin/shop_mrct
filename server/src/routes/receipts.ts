import { Router } from 'express';
import { pool, tx } from '../db';
import { ApiError, reqInt, reqStr, wrap } from '../http';
import { requireOffice, requireStore } from '../services/auth';
import { auditTx } from '../services/audit';
import { expiryValidSql, localDaySql } from '../services/production';
import { recordMovement } from '../services/finished-movements';

export const receiptsRouter = Router();

// Данные берутся из отгрузки и подтверждённой фасовки. Цены и себестоимость здесь не нужны.
receiptsRouter.get('/', wrap(async (req,res)=>{
  const store = req.user!.storeId;
  const {rows} = await pool.query(`
    select a.id,d.store_id as "storeId",s.name as store,d.delivery_date::text as date,
      concat(d.doc_year,'-',d.doc_no) as number,a.qty as shipped,b.id as batch,
      b.expires_on::text as expires,b.held or not ${expiryValidSql('b', localDaySql)} as blocked,
      concat_ws(' · ',line->>'name',line->>'packName') as name,
      r.received_at as received,r.reason,r.missing,r.refused,r.damaged,r.excess,
      r.photo is not null as "hasPhoto",r.decision,r.decision_reason as resolution,
      h.accepted,h.available,h.quarantined,h.unresolved,h.returned,h.shortage
    from pilot_store_balances h join pilot_allocations a on a.id=h.allocation_id
    join pilot_batches b on b.id=a.batch_id join order_documents d on d.id=a.document_id
    join stores s on s.id=d.store_id join pilot_order_versions v on v.id=a.version_id
    join lateral jsonb_array_elements(v.lines) line on (line->>'packagingId')::int=b.sku_id
    left join pilot_store_receipts r on r.allocation_id=a.id
    where ($1::int is null or d.store_id=$1)
      and ($1::int is not null or h.quarantined+h.unresolved>0)
    order by r.received_at is null desc,d.delivery_date desc,a.id`,[store]);
  res.json(rows);
}));

receiptsRouter.get('/:id/photo',wrap(async(req,res)=>{
  const {rows:[row]}=await pool.query(`select r.photo from pilot_store_receipts r
    join pilot_store_balances h using(allocation_id)
    where r.allocation_id=$1 and ($2::int is null or h.store_id=$2)`,[reqInt(req.params,'id'),req.user!.storeId]);
  if (!row?.photo) throw new ApiError(404,'Фото не найдено');
  res.set('Cache-Control','no-store').json({photo:row.photo});
}));

function quantity(value:unknown) {
  if (typeof value!=='number' || !Number.isSafeInteger(value) || value<0 || value>999999)
    throw new ApiError(400,'Укажите целое количество упаковок');
  return value;
}

function commandKey(body:Record<string,unknown>) {
  const key=reqStr(body,'key');
  if (!/^[a-zA-Z0-9_-]{8,100}$/.test(key)) throw new ApiError(400,'Неверный ключ операции');
  return key;
}

receiptsRouter.post('/',requireStore,wrap(async(req,res)=>{
  const user=req.user!, body=req.body ?? {}, id=reqInt(body,'id'), key=commandKey(body);
  const accepted=quantity(body.accepted), damaged=quantity(body.damaged), refused=quantity(body.refused);
  const excess=quantity(body.excess);
  const reason=typeof body.reason==='string' ? body.reason.trim() : '';
  const photo=body.photo ?? null;
  if (photo!==null && (typeof photo!=='string' || photo.length>800000 ||
      !/^data:image\/jpeg;base64,\/9j\/[A-Za-z0-9+/]+={0,2}$/.test(photo)))
    throw new ApiError(400,'Нужно фото JPEG до 580 КБ');
  res.json(await tx(async c=>{
    await c.query('select pg_advisory_xact_lock(71006,hashtext($1))',[key]);
    const {rows:[a]}=await c.query(`select a.qty,a.batch_id,d.order_id from pilot_allocations a
      join order_documents d on d.id=a.document_id join pilot_batches b on b.id=a.batch_id
      where a.id=$1 and d.store_id=$2 and a.state='transit' for update of a,b`,[id,user.storeId]);
    if (!a) throw new ApiError(404,'Поставка не найдена');
    const missing=a.qty-accepted-damaged-refused;
    if (missing<0 || (excess && missing)) throw new ApiError(400,'Сверьте отгрузку и излишек');
    if (reason.length>500 || ((missing+damaged+refused+excess)>0 && !reason))
      throw new ApiError(400,'Укажите причину расхождения до 500 символов');
    const {rows:[old]}=await c.query(`select * from pilot_store_receipts where command_key=$1 or allocation_id=$2`,[key,id]);
    if (old) {
      if (old.command_key===key && old.allocation_id===id && old.actor_id===user.id &&
          old.accepted===accepted && old.damaged===damaged && old.refused===refused &&
          old.excess===excess && old.reason===reason && old.photo===photo) return {id};
      throw new ApiError(409,'Приёмка уже проведена или ключ занят. Обновите список');
    }
    const inserted=await c.query(`insert into pilot_store_receipts
      (allocation_id,accepted,damaged,refused,excess,missing,reason,photo,actor_id,command_key)
      select $1,$2,$3,$4,$5,$6,$7,$8,$9,$10 from pilot_batches b join pilot_allocations a on a.batch_id=b.id
      where a.id=$1 and ($2::int=0 or (not b.held and ${expiryValidSql('b', localDaySql)} and b.produced_on<=${localDaySql}))`,
      [id,accepted,damaged,refused,excess,missing,reason,photo,user.id,key]);
    if (!inserted.rowCount) throw new ApiError(409,'Партия заблокирована или истёк срок. Оформите отказ');
    if (accepted>0) await recordMovement(c,{ batchId:a.batch_id, kind:'receive', qty:accepted,
      location:'store', storeId:user.storeId, allocationId:id, commandKey:key, actorId:user.id,
      reasonCode:null, reason:null, details:{ missing, damaged, refused, excess, reason } });
    const quarantined=damaged+refused+excess;
    if (quarantined>0) await recordMovement(c,{ batchId:a.batch_id, kind:'hold', qty:quarantined,
      location:'store', storeId:user.storeId, allocationId:id, commandKey:key, actorId:user.id,
      reasonCode:'receipt', reason:reason || null, details:{ damaged, refused, excess } });
    await auditTx(c,user,{action:'post',entity:'store_order',entityId:a.order_id,
      title:'Приёмка в магазине',details:{id,accepted,missing,damaged,refused,excess,reason,hasPhoto:!!photo}});
    return {id};
  }));
}));

receiptsRouter.post('/resolve',requireOffice,wrap(async(req,res)=>{
  const user=req.user!, body=req.body ?? {}, id=reqInt(body,'id'), key=commandKey(body);
  const reason=reqStr(body,'reason').trim();
  if (!reason || reason.length>500) throw new ApiError(400,'Нужно основание решения');
  res.json(await tx(async c=>{
    await c.query('select pg_advisory_xact_lock(71007,hashtext($1))',[key]);
    const {rows:[r]}=await c.query(`select r.*,d.order_id,d.store_id,a.batch_id from pilot_store_receipts r
      join pilot_allocations a on a.id=r.allocation_id join order_documents d on d.id=a.document_id
      where r.allocation_id=$1 for update of r`,[id]);
    if (!r) throw new ApiError(404,'Акт не найден');
    if (r.missing && !user.isAdmin) throw new ApiError(403,'Недостачу подтверждает администратор');
    const returned=r.refused+r.damaged+r.excess;
    const decision=returned ? (r.missing ? 'combined':'returned') : 'shortage';
    if ((!returned && !r.missing) || body.decision!==decision)
      throw new ApiError(409,'Сверьте недостачу и возврат в центр');
    if (r.decision_key===key && r.decision_reason===reason && r.decided_by===user.id) return {id};
    if (r.decision || (await c.query('select 1 from pilot_store_receipts where decision_key=$1',[key])).rowCount)
      throw new ApiError(409,'Решение уже принято или ключ занят');
    await c.query(`update pilot_store_receipts set decision=$2,decision_reason=$3,decided_by=$4,
      decided_at=clock_timestamp(),decision_key=$5 where allocation_id=$1`,[id,decision,reason,user.id,key]);
    if (returned>0) await recordMovement(c,{ batchId:r.batch_id, kind:'return_center', qty:returned,
      location:'store', storeId:r.store_id, allocationId:id, commandKey:key, actorId:user.id,
      reasonCode:'receipt', reason, details:{ decision, returned, missing:r.missing } });
    if (r.missing>0) await recordMovement(c,{ batchId:r.batch_id, kind:'shortage', qty:r.missing,
      location:'store', storeId:r.store_id, allocationId:id, commandKey:key, actorId:user.id,
      reasonCode:'receipt', reason, details:{ decision, missing:r.missing } });
    await auditTx(c,user,{action:'approve',entity:'store_order',entityId:r.order_id,
      title:'Разбор приёмки',details:{id,decision,reason,returned,missing:r.missing}});
    return {id};
  }));
}));
