import { PoolClient } from 'pg';
import { ApiError } from '../http';
import { config } from '../config';
import type { Actor } from './audit';

export type MovementType = 'receipt' | 'writeoff' | 'adjustment';

export interface MoveInput {
  productId: number;
  type: MovementType;
  /** Изменение остатка в базовых единицах (со знаком: + приход, − расход) */
  delta: number;
  unitCost?: number;
  docType?: string;
  docId?: number;
  comment?: string;
  /** Кто сделал движение: пишется в movements.user_login — видно в журнале склада. */
  actor?: Actor;
  /** Партия, к которой относится движение (приход создаёт, списание забирает). */
  lotId?: number | null;
  /** Когда фактически произошло движение (для истории из накладных), по умолчанию — сейчас. */
  at?: string | Date;
}

/**
 * Применяет движение по складу: обновляет stock.qty и средневзвешенную себестоимость,
 * пишет строку в journal movements. Вызывается внутри транзакции.
 */
export async function applyMovement(client: PoolClient, m: MoveInput): Promise<void> {
  // строка остатков должна существовать у каждого продукта, но номенклатура из миграций/импорта
  // иногда приходит без неё — заводим нулевую строку прямо здесь, движение сразу её обновит.
  const selectStock = () =>
    client.query(
      'select qty::float8 as qty, avg_cost::float8 as avg_cost from stock where product_id = $1 for update',
      [m.productId]
    );
  let { rows } = await selectStock();
  if (rows.length === 0) {
    const inserted = await client.query(
      `insert into stock (product_id, qty, avg_cost)
       select p.id, 0, 0 from materials p where p.id = $1
       on conflict (product_id) do nothing
       returning qty::float8 as qty, avg_cost::float8 as avg_cost`,
      [m.productId]
    );
    rows = inserted.rows.length ? inserted.rows : (await selectStock()).rows;
    if (rows.length === 0) throw new ApiError(404, `Продукт #${m.productId} не найден — движение не провести`);
  }

  const oldQty: number = rows[0].qty;
  const oldCost: number = rows[0].avg_cost;
  const newQty = oldQty + m.delta;

  if (!config.allowNegativeStock && m.type !== 'receipt' && newQty < -1e-9) {
    throw new ApiError(409, `Недостаточно сырья на складе (продукт #${m.productId}): есть ${oldQty}, нужно ${-m.delta}`);
  }

  if (config.batch && (m.lotId != null || (m.type === 'receipt' && m.unitCost !== undefined))) {
    // Сохраняем также стоимость ещё не разобранной части старого остатка.
    await client.query(`update stock set
      avg_cost=case when qty+$2::numeric=0 then 0
        else (qty*avg_cost+$2::numeric*$3::numeric)/(qty+$2::numeric) end,
      qty=qty+$2::numeric, updated_at=now() where product_id=$1`, [m.productId, m.delta, m.unitCost ?? oldCost]);
  } else {
    // Средневзвешенная себестоимость считается в numeric внутри БД:
    // double в JS даёт хвосты (0.15000000000000002) и портит отчёты.
    await client.query(
      `update stock set
         qty = qty + $2::numeric,
         avg_cost = case
           when $3::text = 'receipt' and $4::numeric is not null then
             case when qty + $2::numeric > 0
                  then round((qty * avg_cost + $2::numeric * $4::numeric) / (qty + $2::numeric), 6)
                  else round($4::numeric, 6) end
           else avg_cost
         end,
         updated_at = now()
       where product_id = $1`,
      [m.productId, m.delta, m.type, m.unitCost ?? null]
    );
  }
  await client.query(
    `insert into movements (product_id, type, qty, unit_cost, doc_type, doc_id, comment, user_id, user_login, lot_id, created_at)
     values ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, coalesce($11::timestamptz, now()))`,
    [
      m.productId, m.type, m.delta, m.unitCost ?? (m.type === 'writeoff' ? oldCost : 0),
      m.docType ?? null, m.docId ?? null, m.comment ?? null,
      m.actor?.id ?? null, m.actor?.login ?? null, m.lotId ?? null, m.at ?? null,
    ]
  );
}

/**
 * Приход с партией: каждая поставка становится отдельной партией со своим сроком и ценой,
 * движение прихода хранит ссылку на неё.
 */
export async function receiveWithLot(
  client: PoolClient,
  m: MoveInput & { receivedOn?: string; note?: string; waybillItemId?: number;
    supplierBatch?: string; expiresOn?: string; held?: boolean; noExpiry?: boolean;
    documentQty?: number; documentPrice?: number }
): Promise<number> {
  if (!(m.delta > 0)) throw new ApiError(400, 'Партия создаётся только приходом с положительным количеством');
  const { rows } = await client.query<{ id: number }>(
    `insert into stock_lots (product_id, received_on, qty, qty_left, unit_cost, doc_type, doc_id, note,
                            created_at, waybill_item_id, supplier_batch, expires_on, expiry_source, held, document_qty, document_price)
     values ($1, coalesce($2::date, (now() at time zone 'Europe/Belgrade')::date), $3, $3, $4, $5, $6, $7, coalesce($8::timestamptz, now()),
             $9, $10, $11::date, case when $12 then 'indefinite' when $11::date is null then 'unknown' else 'document' end,
             $13, $14, $15)
     returning id`,
    [m.productId, m.receivedOn ?? null, m.delta, m.unitCost ?? 0, m.docType ?? null, m.docId ?? null,
     m.note ?? null, m.at ?? null, m.waybillItemId ?? null, m.supplierBatch ?? null, m.expiresOn ?? null, m.noExpiry ?? false,
     m.held ?? false, m.documentQty ?? null, m.documentPrice ?? null]
  );
  await applyMovement(client, { ...m, type: 'receipt', lotId: rows[0].id });
  return rows[0].id;
}

export interface FifoTake {
  lotId: number | null;
  qty: number;
  unitCost: number;
  expiresOn?: string | null;
}

type Selection = {
  cost: number; enough: boolean; stockQty: number; available: number; uncovered?: number;
  takes: FifoTake[]; blocked: Record<string, number>;
};

// В пилоте расчёт и проведение используют одну выборку и одинаковую календарную
// дату. Сначала фиксируется общий остаток, затем слои в порядке их ID.
async function selectLots(client: PoolClient, productId: number, qty: number,
    asOf: string | Date | undefined, lock: boolean): Promise<Selection> {
  if (!Number.isFinite(qty) || qty <= 0) throw new ApiError(400, 'Количество должно быть положительным');
  const { rows: [stock] } = await client.query(`
    select qty::float8 qty, avg_cost::float8 cost from stock where product_id=$1 ${lock ? 'for update' : ''}`, [productId]);
  if (!stock && lock) throw new ApiError(404, 'Материал не найден на складе');
  const stockQty = stock?.qty ?? 0;
  const pilot = config.batch;
  const { rows } = await client.query(`
    with locked as materialized (
      select l.id, l.qty_left, l.unit_cost, l.received_on, l.expires_on,
             case when $4 then l.reserved_qty else 0 end reserved,
             case when $4 then pilot_lot_block(l, m.shelf_life_days,
               (coalesce($3::timestamptz,now()) at time zone 'Europe/Belgrade')::date) end reason
        from stock_lots l join materials m on m.id=l.product_id
       where l.product_id=$1 and l.qty_left>0 and l.status='active'
       order by l.id ${lock ? 'for update of l' : ''}
    ), balances as (
      select *, case when reason is null then qty_left-reserved else 0 end free,
             case when $4 then expires_on end deadline
        from locked
    )
    select id, unit_cost::float8, expires_on::text, reason, free::float8,
           (qty_left-free)::float8 as blocked,
           sum(qty_left) over()::float8 as total, sum(free) over()::float8 as available,
           least(free,greatest(0,$2::numeric-coalesce(sum(free) over(
             order by deadline nulls last,received_on,id rows between unbounded preceding and 1 preceding),0)))::float8 as take
      from balances order by deadline nulls last,received_on,id`, [productId, qty, asOf ?? null, pilot]);
  const available = pilot ? rows[0]?.available ?? 0 : stockQty;
  const gap = pilot ? stockQty - (rows[0]?.total ?? 0) : 0;
  const takes: FifoTake[] = [];
  const blocked: Record<string, number> = {};
  for (const r of rows) {
    const reason = r.reason ?? 'reserved';
    if (r.blocked) blocked[reason] = (blocked[reason] ?? 0) + r.blocked;
    if (r.take > 0) takes.push({ lotId: Number(r.id), qty: r.take, unitCost: r.unit_cost, expiresOn: r.expires_on });
  }
  if (!pilot) {
    const missing = qty - takes.reduce((sum, t) => sum+t.qty, 0);
    if (missing > 1e-9) takes.push({ lotId: null, qty: missing, unitCost: stock?.cost ?? 0 });
  }
  const uncovered = gap || undefined;
  return { cost: takes.reduce((sum,t) => sum+t.qty*t.unitCost, 0), takes, stockQty, available,
    enough: !uncovered && available >= qty, uncovered, blocked };
}

export function fifoPreview(client: PoolClient, productId: number, qty: number, asOf?: string | Date) {
  return selectLots(client, productId, qty, asOf, false);
}

export async function writeoffFifo(
  client: PoolClient,
  m: { productId: number; qty: number; docType?: string; docId?: number; comment?: string; actor?: Actor; at?: string | Date }
): Promise<{ cost: number; takes: FifoTake[] }> {
  const plan = await selectLots(client, m.productId, m.qty, m.at, true);
  if (plan.uncovered) throw new ApiError(409, `Расхождение с партиями ${plan.uncovered}. Требуется сверка склада`);
  if (!plan.enough && (config.batch || !config.allowNegativeStock)) {
    throw new ApiError(409, `Недостаточно доступного сырья. Есть ${plan.available}, нужно ${m.qty}`);
  }
  for (const part of plan.takes) {
    if (part.lotId != null) {
      await client.query('update stock_lots set qty_left=qty_left-$2::numeric where id=$1', [part.lotId, part.qty]);
    }
    await applyMovement(client, { ...m, type: 'writeoff', delta: -part.qty, unitCost: part.unitCost, lotId: part.lotId });
  }
  await revalueCoveredStock(client, m.productId);
  return { cost: plan.cost, takes: plan.takes };
}

// Сумму старого неразобранного остатка не заменяем оценкой известных партий.
export async function revalueCoveredStock(c: PoolClient, productId: number) {
  await c.query(`update stock s set avg_cost=case when s.qty=0 then 0 else x.amount/s.qty end
    from (select coalesce(sum(qty_left),0) qty, coalesce(sum(qty_left*unit_cost),0) amount
      from stock_lots where product_id=$1 and status='active') x
    where s.product_id=$1 and s.qty=x.qty`, [productId]);
}
