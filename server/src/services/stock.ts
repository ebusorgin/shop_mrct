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
  m: MoveInput & { receivedOn?: string; note?: string }
): Promise<number> {
  if (!(m.delta > 0)) throw new ApiError(400, 'Партия создаётся только приходом с положительным количеством');
  const { rows } = await client.query<{ id: number }>(
    `insert into stock_lots (product_id, received_on, qty, qty_left, unit_cost, doc_type, doc_id, note, created_at)
     values ($1, coalesce($2::date, current_date), $3, $3, $4, $5, $6, $7, coalesce($8::timestamptz, now()))
     returning id`,
    [m.productId, m.receivedOn ?? null, m.delta, m.unitCost ?? 0, m.docType ?? null, m.docId ?? null,
     m.note ?? null, m.at ?? null]
  );
  await applyMovement(client, { ...m, type: 'receipt', lotId: rows[0].id });
  return rows[0].id;
}

export interface FifoTake {
  lotId: number | null;
  qty: number;
  unitCost: number;
}

/**
 * Списание по FIFO: сначала самые ранние партии. Каждая партия даёт отдельную строку журнала,
 * чтобы было видно, из какого прихода ушло сырьё. Средняя себестоимость остатка пересчитывается
 * по оставшимся партиям.
 */
export async function writeoffFifo(
  client: PoolClient,
  m: { productId: number; qty: number; docType?: string; docId?: number; comment?: string; actor?: Actor; at?: string | Date }
): Promise<{ cost: number; takes: FifoTake[] }> {
  if (!(m.qty > 0)) throw new ApiError(400, 'Списание: количество должно быть положительным');
  const stock = await client.query<{ qty: number; avg_cost: number }>(
    'select qty::float8 as qty, avg_cost::float8 as avg_cost from stock where product_id = $1 for update',
    [m.productId]
  );
  if (!stock.rows.length) throw new ApiError(404, `Продукт #${m.productId} не найден на складе`);
  const oldQty = Number(stock.rows[0].qty);
  const oldCost = Number(stock.rows[0].avg_cost);
  if (!config.allowNegativeStock && oldQty + 1e-9 < m.qty) {
    throw new ApiError(409, `Недостаточно сырья на складе (продукт #${m.productId}): есть ${oldQty}, нужно ${m.qty}`);
  }

  const lots = await client.query<{ id: number; qty_left: number; unit_cost: number; received_on: string }>(
    `select id, qty_left::float8 as qty_left, unit_cost::float8 as unit_cost, received_on::text as received_on
       from stock_lots where product_id = $1 and qty_left > 0
      order by received_on, id for update`,
    [m.productId]
  );

  let need = m.qty;
  let cost = 0;
  const takes: FifoTake[] = [];
  const insertTake = async (take: number, unitCost: number, lotId: number | null) => {
    await client.query(
      `insert into movements (product_id, type, qty, unit_cost, doc_type, doc_id, comment, user_id, user_login, lot_id, created_at)
       values ($1, 'writeoff', $2, $3, $4, $5, $6, $7, $8, $9, coalesce($10::timestamptz, now()))`,
      [m.productId, -take, unitCost, m.docType ?? null, m.docId ?? null, m.comment ?? null,
       m.actor?.id ?? null, m.actor?.login ?? null, lotId, m.at ?? null]
    );
  };
  for (const lot of lots.rows) {
    if (need <= 1e-9) break;
    const take = Math.min(need, Number(lot.qty_left));
    if (!(take > 1e-9)) continue;
    // остаток партии меньше 1e-9 — это пыль от float; закрываем партию ровно в ноль
    await client.query(
      'update stock_lots set qty_left = case when qty_left - $2 < 1e-9 then 0 else qty_left - $2 end where id = $1',
      [lot.id, take]
    );
    await insertTake(take, Number(lot.unit_cost), Number(lot.id));
    cost += take * Number(lot.unit_cost);
    takes.push({ lotId: Number(lot.id), qty: take, unitCost: Number(lot.unit_cost) });
    need -= take;
  }
  if (need > 1e-9) {
    // остаток без партий (данные до введения партий) — списываем по средней
    await insertTake(need, oldCost, null);
    cost += need * oldCost;
    takes.push({ lotId: null, qty: need, unitCost: oldCost });
  }

  const rem = await client.query<{ q: number; v: number }>(
    'select coalesce(sum(qty_left),0)::float8 as q, coalesce(sum(qty_left * unit_cost),0)::float8 as v from stock_lots where product_id = $1',
    [m.productId]
  );
  const newQty = Math.abs(oldQty - m.qty) < 1e-9 ? 0 : oldQty - m.qty;
  const lotQty = Number(rem.rows[0].q);
  const lotValue = Number(rem.rows[0].v);
  let avgCost = oldCost;
  if (lotQty > 1e-9) avgCost = lotValue / lotQty;
  else if (newQty <= 1e-9) avgCost = 0;
  await client.query('update stock set qty = $2, avg_cost = $3, updated_at = now() where product_id = $1', [
    m.productId, newQty, avgCost,
  ]);
  return { cost, takes };
}

/** Оценка списания по FIFO без записи: сколько уйдёт из каких партий и хватает ли остатка. */
export async function fifoPreview(
  client: PoolClient,
  productId: number,
  qty: number
): Promise<{ cost: number; enough: boolean; stockQty: number; takes: FifoTake[] }> {
  const stock = await client.query<{ qty: number; avg_cost: number }>(
    'select qty::float8 as qty, avg_cost::float8 as avg_cost from stock where product_id = $1',
    [productId]
  );
  const oldQty = stock.rows.length ? Number(stock.rows[0].qty) : 0;
  const oldCost = stock.rows.length ? Number(stock.rows[0].avg_cost) : 0;
  const lots = await client.query<{ id: number; qty_left: number; unit_cost: number }>(
    `select id, qty_left::float8 as qty_left, unit_cost::float8 as unit_cost
       from stock_lots where product_id = $1 and qty_left > 0 order by received_on, id`,
    [productId]
  );
  let need = qty;
  let cost = 0;
  const takes: FifoTake[] = [];
  for (const lot of lots.rows) {
    if (need <= 1e-9) break;
    const take = Math.min(need, Number(lot.qty_left));
    if (!(take > 1e-9)) continue;
    cost += take * Number(lot.unit_cost);
    takes.push({ lotId: Number(lot.id), qty: take, unitCost: Number(lot.unit_cost) });
    need -= take;
  }
  if (need > 1e-9) {
    cost += need * oldCost;
    takes.push({ lotId: null, qty: need, unitCost: oldCost });
  }
  return { cost, enough: oldQty + 1e-9 >= qty, stockQty: oldQty, takes };
}
