import { fingerprint, recordOrderVersion, type SourceCell } from './order-version';
import { ensureOrderableSkus } from './store-catalog';
import { createHash } from 'node:crypto';
import type { PoolClient } from 'pg';
import { ApiError } from '../http';
import { pool, tx } from '../db';
import { auditTx, type Actor } from './audit';
import { lockDeliveryDate, orderLockReason } from './accounting-guards';

export interface ImportOptions {
  actor?: Actor;
  preview?: boolean;
  expected?: string;
}

interface Candidate {
  cells:SourceCell[];
  date: string;
  storeId: number;
  items: Map<number, number>;
}

type Item = { packagingId: number; qty: number };
interface Difference {
  cells:SourceCell[];
  deltas:{packagingId:number;delta:number}[];
  date: string;
  storeId: number;
  before: Item[];
  proposed: Item[];
  reason: string | null;
}

async function saveConflict(client: PoolClient, change: Difference, actor: Actor) {
  const { date, storeId, before, proposed, reason } = change;
  const params = [date, storeId, JSON.stringify(before), JSON.stringify(proposed), reason,
    actor?.id ?? null, actor?.login ?? 'system'];
  const { rows } = await client.query(`
    insert into pilot_order_conflicts as q(delivery_date,store_id,source,before_items,proposed_items,
      reason,proposed_by,proposed_login)
    select $1::date,$2::int,'sheet',$3::jsonb,$4::jsonb,$5::text,$6::int,$7::text
    where not exists (
      select 1 from pilot_order_conflicts where delivery_date=$1 and store_id=$2 and source='sheet'
       and resolved_at is not null and before_items=$3::jsonb and proposed_items=$4::jsonb and reason=$5
    )
    on conflict(delivery_date,store_id,source) where resolved_at is null do update
    set before_items=excluded.before_items, proposed_items=excluded.proposed_items,
        reason=excluded.reason, proposed_by=excluded.proposed_by,
        proposed_login=excluded.proposed_login, created_at=now()
    where (q.before_items,q.proposed_items,q.reason)
      is distinct from (excluded.before_items,excluded.proposed_items,excluded.reason)
    returning id`, params);
  if (rows.length) await auditTx(client, actor, { action: 'sync', entity: 'store_order',
    entityId: rows[0].id, title: 'Импорт отложен до сверки заказа', details: { ...change, source: 'sheet' } });
}

export async function compareAndImport(orders: Candidate[], options: ImportOptions) {
  return tx(async client => {
    const changes: Difference[] = [];
    const actor = options.actor;
    for (const date of [...new Set(orders.map(o => o.date))].sort()) await lockDeliveryDate(client, date);
    for (const { date, storeId, items,cells } of orders) {
      const { rows: before } = await client.query<Item>(`
        select i.packaging_id as "packagingId",i.qty::int qty from store_orders o
        join store_order_items i on i.order_id=o.id where o.delivery_date=$1 and o.store_id=$2
        order by i.packaging_id`, [date, storeId]);
      // Пустые и непривязанные ячейки не аннулируют другие строки.
      const merged = new Map(before.map(l=>[l.packagingId,l.qty]));
      for (const [id,qty] of items) if (qty) merged.set(id,qty); else merged.delete(id);
      const proposed = [...merged.entries()].sort(([a],[b]) => a-b).map(([packagingId, qty]) => ({ packagingId, qty }));
      if (JSON.stringify(before) === JSON.stringify(proposed)) continue;
      const reason = await orderLockReason(client, date, storeId);
      const deltas = [...items].map(([packagingId,n])=>({packagingId,delta:n-(before.find(b=>b.packagingId===packagingId)?.qty ?? 0)}));
      changes.push({ date, storeId, before, proposed, reason, cells, deltas });
    }
    const token = createHash('sha256').update(JSON.stringify(changes)).digest('hex');
    if (options.expected !== undefined && options.expected !== token) {
      throw new ApiError(409, 'Заказ, лист или состояние документа изменились. Повторите сравнение');
    }
    let applied = 0;
    if (options.preview) return { changes, token, applied };
    for (const change of changes) {
      if (change.reason) {
        await saveConflict(client, change, actor);
        continue;
      }
      const { date, storeId, proposed } = change;
      // Справочник мог измениться между чтением копии листа и применением.
      // Блокируем только переданные листом позиции, не трогая пропущенные строки.
      await ensureOrderableSkus(change.cells.filter(cell=>cell.value>0).map(cell=>cell.packagingId),
        {client, lock:true});
      const { rows: [order] } = await client.query(`
        insert into store_orders(store_id,delivery_date,created_by,updated_by)
          values ($1,$2,$3,$3)
          on conflict(store_id,delivery_date) do update set updated_at=now(), updated_by=excluded.updated_by
          returning id`, [storeId, date, actor?.id ?? null]);
      await client.query('delete from store_order_items where order_id=$1', [order.id]);
      await client.query(`insert into store_order_items(order_id,packaging_id,qty)
        select $1,"packagingId",qty from jsonb_to_recordset($2) x("packagingId" int, qty int)`,
        [order.id, JSON.stringify(proposed)]);
      await recordOrderVersion(client,order.id,'sheet',actor,change.cells);
      await auditTx(client, actor, { action: 'sync', entity: 'store_order', entityId: order.id,
        title: 'Импорт заказа из сохранённого листа', details: { ...change, source: 'sheet' } });
      applied++;
    }
    return { changes, token, applied };
  });
}

const conflictFields = `
    select id::text, delivery_date::text as date, store_id as "storeId", source,
           before_items as before, proposed_items as proposed, reason, proposed_login as login,
           created_at as "createdAt"
      from pilot_order_conflicts where resolved_at is null`;

export async function pendingConflicts() {
  const {rows} = await pool.query(conflictFields+' order by created_at desc,id desc');
  return {rows:rows.map(row=>({...row,version:fingerprint(row)}))};
}

export async function keepOrder(id: string, decision: string, actor: Actor, version:unknown) {
  if (!/^\d+$/.test(id) || !decision.trim()) throw new ApiError(400, 'Укажите номер и основание решения');
  return tx(async c => {
    const { rows: [open] } = await c.query(conflictFields+' and id=$1 for update',[id]);
    if (!open || version!==fingerprint(open))
      throw new ApiError(409,'Расхождение изменилось или уже закрыто. Сверьте обновлённую очередь');
    const { rows: [row] } = await c.query(`
      update pilot_order_conflicts set decision=$2,resolved_at=now(),resolved_by=$3
       where id=$1 and resolved_at is null returning store_id,delivery_date,before_items,proposed_items`,
      [id, decision.trim(), actor?.id ?? null]);
    if (!row) throw new ApiError(409, 'Конфликт уже закрыт или не найден');
    await auditTx(c, actor, { action: 'approve', entity: 'store_order', entityId: id,
      title: 'Сохранён заказ без замены из листа', details: { ...row, decision } });
  });
}
