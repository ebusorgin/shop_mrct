import type { PoolClient } from 'pg';
import { pool, tx } from '../db';
import { ApiError, reqInt, reqNum, reqStr } from '../http';
import { auditTx } from './audit';
import type { AuthUser } from './auth';
import { checkParts, lotFields, lotParts } from './lot-parts';
import { applyMovement, revalueCoveredStock } from './stock';

type Input = Record<string, unknown>;

export async function lotLedger(productId: number) {
  const { rows } = await pool.query(`
    select l.id::float8 id,l.received_on::text as "receivedOn",l.expires_on::text as "expiresOn",
           l.expiry_source as "expirySource",l.supplier_batch as "supplierBatch",l.qty::float8 qty,
           l.qty_left::float8 as "qtyLeft",l.unit_cost::float8 as "unitCost",l.held,
           l.reserved_qty::float8 as reserved,l.doc_type as "docType",l.doc_id as "docId",
           l.location_code as location,l.status, w.number as "waybillNumber", w.supplier,
           pilot_lot_block(l,m.shelf_life_days,(now() at time zone 'Europe/Belgrade')::date) as blocked,
           coalesce((select jsonb_agg(jsonb_build_object('id',a.id,'kind',a.kind,'reason',a.reason,
              'qty',a.qty,'unitCost',a.unit_cost,'at',a.created_at) order by a.id desc)
              from pilot_lot_acts a where a.lot_id=l.id),'[]') as acts
      from stock_lots l join materials m on m.id=l.product_id
      left join waybills w on l.doc_type='waybill' and w.id=l.doc_id
     where l.product_id=$1
     order by (l.qty_left>0) desc,l.expires_on nulls last,l.received_on,l.id`, [productId]);
  return rows;
}

// Вызывается под блокировкой склада. Движение с последующим сторно тоже меняет версию.
async function balance(c: PoolClient, productId: number) {
  const { rows: [s] } = await c.query(`
    select s.qty,s.avg_cost,m.unit_id,m.shelf_life_days,
      (select max(id)::text from movements where product_id=s.product_id) as version,
      (select coalesce(sum(qty),0)=s.qty from movements where product_id=s.product_id) as reconciled,
      (select max(id) from pilot_lot_acts where product_id=s.product_id) as act,
      s.qty-l.qty as gap, s.qty*s.avg_cost-l.amount as amount,
      (now() at time zone 'Europe/Belgrade')::date::text as today
    from stock s join materials m on m.id=s.product_id
    cross join lateral (select coalesce(sum(qty_left),0) qty,coalesce(sum(qty_left*unit_cost),0) amount
      from stock_lots where product_id=s.product_id and status='active') l
    where s.product_id=$1 and m.active`, [productId]);
  if (!s) throw new ApiError(404, 'Нет активной складской позиции');
  if (!s.reconciled) throw new ApiError(409, 'Журнал и остаток не сходятся. Сначала сверьте движения');
  return s;
}

async function lockStock(c: PoolClient, productId: number) {
  await c.query('select id from materials where id=$1 for share', [productId]);
  await c.query('select product_id from stock where product_id=$1 for update', [productId]);
}

export function startCount(input: Input, actor: AuthUser) {
  const productId = reqInt(input,'productId');
  return tx(async c => {
    await lockStock(c,productId);
    const snapshot = await balance(c,productId);
    if (Number(snapshot.gap)<=0 || Number(snapshot.amount)<0) {
      throw new ApiError(409, 'Нет положительного остатка для разнесения либо требуется сверка стоимости');
    }
    const { rows: [count] } = await c.query(`
      insert into pilot_stock_counts(product_id,counted_by,snapshot) values($1,$2,$3)
      returning id, cutoff`, [productId, actor.id, snapshot]);
    await auditTx(c,actor,{ action:'create', entity:'stock', entityId: productId,
      title:'Начата сверка партий', details:{ countId:count.id, snapshot } });
    return { ...count, productId, qty:Number(snapshot.gap), value:Number(snapshot.amount), today:snapshot.today };
  });
}

export function closeCount(input: Input, actor: AuthUser) {
  const id = reqInt(input,'countId');
  const reason = reqStr(input,'reason');
  const parts = lotParts(input.parts);
  return tx(async c => {
    const { rows: [count] } = await c.query(`
      select *, parts=$2::jsonb and reason=$3 and closed_by=$4 as same from pilot_stock_counts where id=$1 for update`,
      [id, JSON.stringify(parts), reason, actor.id]);
    if (!count) throw new ApiError(404, 'Сверка не найдена');
    if (count.closed_at) {
      if (!count.same) throw new ApiError(409, 'Эта сверка уже проведена');
      return { lotIds: count.lot_ids };
    }
    const productId = count.product_id;
    await lockStock(c, productId);
    const stock = await balance(c,productId);
    if (!(await c.query('select 1 from pilot_stock_counts where id=$1 and snapshot=$2::jsonb',[id,stock])).rowCount) {
      throw new ApiError(409, 'После начала подсчёта остаток или журнал изменился. Начните новую сверку');
    }
    await checkParts(c,parts,stock.gap,stock.amount,stock.shelf_life_days);
    const lotIds: number[] = [];
    for (const p of parts) {
      if (!p.receivedOn || p.receivedOn>stock.today) throw new ApiError(400,'Для начальной партии укажите подтверждённую дату прихода не позднее сегодня');
      const { rows: [lot] } = await c.query(`
        insert into stock_lots(product_id,received_on,qty,qty_left,unit_cost,doc_type,doc_id,note,
              supplier_batch,expires_on,expiry_source,held)
        values($1,$2,$3,$3,$4,'opening',$5,$6,$7,$8,$9,$10) returning id`,
        [productId,p.receivedOn,p.qty,p.price,id,reason,p.supplierBatch ?? null,p.expiresOn ?? null,
          p.noExpiry ? 'indefinite' : p.expiresOn ? 'inventory' : 'unknown',p.held ?? false]);
      lotIds.push(Number(lot.id));
    }
    // Исходный журнал уже содержит эти поступления. Здесь не создаём движений и не меняем стоимость.
    await c.query(`update pilot_stock_counts set closed_at=now(),closed_by=$2,reason=$3,
      parts=$4,lot_ids=$5 where id=$1`, [id,actor.id,reason,JSON.stringify(parts),JSON.stringify(lotIds)]);
    await auditTx(c,actor,{action:'approve',entity:'stock',entityId:productId,title:'Подтверждены начальные партии',
      details:{countId:id,reason,lotIds,parts,cutoff:count.cutoff}});
    return { lotIds };
  });
}

const titles = {
  shortage:'Недостача', surplus:'Излишек', loss:'Порча', return:'Возврат поставщику',
  hold:'Карантин', release:'Снятие с карантина', verify:'Уточнение маркировки',
};

export function lotAct(input: Input, actor: AuthUser) {
  const key = reqStr(input,'key');
  if (!/^[a-zA-Z0-9_.:-]{8,128}$/.test(key)) throw new ApiError(400,'Некорректный ключ акта');
  const lotId = reqInt(input,'lotId');
  const kind = reqStr(input,'kind') as keyof typeof titles;
  if (!Object.hasOwn(titles,kind)) throw new ApiError(400,'Неизвестный вид акта');
  const reason = reqStr(input,'reason');
  const metadata = kind==='hold' || kind==='release' || kind==='verify';
  const qty = metadata ? 0 : reqNum(input,'qty');
  if (!metadata && qty<=0) throw new ApiError(400,'Количество должно быть положительным');
  const request = { ...input, actor:actor.id };
  return tx(async c => {
    await c.query('select pg_advisory_xact_lock(71003,hashtext($1))',[key]);
    const { rows: [old] } = await c.query(
      'select request=$2::jsonb as same,result from pilot_lot_acts where command_key=$1',[key,request]);
    if (old) {
      if (!old.same) throw new ApiError(409,'Ключ уже использован для другого акта');
      return old.result;
    }
    const { rows: [ref] } = await c.query('select product_id from stock_lots where id=$1',[lotId]);
    if (!ref) throw new ApiError(404,'Партия не найдена');
    const productId = ref.product_id;
    await lockStock(c,productId);
    const stock = await balance(c,productId);
    const { rows: [l] } = await c.query(`
      select *,received_on::text as received,qty_left-reserved_qty as free
        from stock_lots where id=$1 and status='active' and location_code='central' for update`,[lotId]);
    if (!l || Number(l.qty_left)<=0) throw new ApiError(409,'Партия закрыта или на другом складе');
    if (!metadata && (Number(stock.gap)!==0 || l.received>stock.today || Number(l.unit_cost)<=0)) {
      throw new ApiError(409,'Сверьте партии, дату поступления и стоимость перед проведением');
    }
    if (kind!=='surplus' && qty>Number(l.free)) throw new ApiError(409,'Количество превышает незарезервированный остаток');
    if (kind==='return' && (l.doc_type!=='waybill' || !l.waybill_item_id)) {
      throw new ApiError(409,'Для возврата нужна исходная накладная');
    }
    const { rows: [act] } = await c.query(`
      insert into pilot_lot_acts(command_key,lot_id,product_id,waybill_id,kind,reason,qty,unit_cost,actor_id,request)
      values ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10) returning id`,
      [key,lotId,productId,l.doc_type==='waybill'?l.doc_id:null,kind,reason,qty,l.unit_cost,actor.id,request]);
    let target = lotId;
    const delta = metadata ? 0 : kind==='surplus' ? qty : -qty;
    if (kind==='verify') {
      const p = lotFields(input);
      if (p.noExpiry && stock.shelf_life_days!=null) throw new ApiError(400,'Есть норматив срока годности');
      if (!p.expiresOn && !p.noExpiry && !p.supplierBatch) throw new ApiError(400,'Уточните срок или серию');
      await c.query(`update stock_lots set supplier_batch=coalesce($2,supplier_batch),
        expires_on=case when $4 then null else coalesce($3::date,expires_on) end,
        expiry_source=case when $4 then 'indefinite' when $3::date is not null then 'verified' else expiry_source end
        where id=$1`,[lotId,p.supplierBatch ?? null,p.expiresOn ?? null,p.noExpiry]);
    } else if (metadata) {
      if (l.held===(kind==='hold')) throw new ApiError(409,'Состояние уже установлено');
      await c.query('update stock_lots set held=$2 where id=$1',[lotId,kind==='hold']);
    } else {
      if (kind==='surplus') {
        const { rows: [added] } = await c.query(`
          insert into stock_lots(product_id,received_on,qty,qty_left,unit_cost,doc_type,doc_id,note,
              supplier_batch,expires_on,expiry_source,held)
          select product_id,received_on,$2,$2,unit_cost,'surplus',$3,$4,supplier_batch,expires_on,expiry_source,held
            from stock_lots where id=$1 returning id`,[lotId,qty,act.id,reason]);
        target = Number(added.id);
      } else {
        await c.query('update stock_lots set qty_left=qty_left-$2 where id=$1',[lotId,qty]);
      }
      await applyMovement(c,{productId,lotId:target,delta,unitCost:Number(l.unit_cost),actor,
        type:kind==='shortage'||kind==='surplus'?'adjustment':'writeoff',
        docType:'lot_'+kind,docId:act.id,comment:titles[kind]+' · '+reason});
      await revalueCoveredStock(c,productId);
    }
    const result = { id:act.id,lotId:target,delta,unitCost:Number(l.unit_cost),value:qty*Number(l.unit_cost) };
    await c.query('update pilot_lot_acts set result=$2 where id=$1',[act.id,result]);
    await auditTx(c,actor,{action:'approve',entity:'stock',entityId:productId,title:titles[kind],
      details:{request, result, before:{qty:l.qty_left,series:l.supplier_batch,expiry:l.expires_on,held:l.held}}});
    return result;
  });
}
