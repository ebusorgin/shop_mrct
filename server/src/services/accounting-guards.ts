import type { PoolClient } from 'pg';
import type { RequestHandler } from 'express';
import { config } from '../config';
import { ApiError } from '../http';

// Одна блокировка на дату, даже когда в таблице списаний ещё нет строк.
// Общая для выписки, проведения и всех трёх способов изменения заказа.
export async function lockDeliveryDate(c: PoolClient, date: string) {
  if (config.batch) await c.query(
    "select pg_advisory_xact_lock(71001, $1::date - date '2000-01-01')", [date]);
}

export async function orderLockReason(c: PoolClient, date: string, storeId: number): Promise<string | null> {
  if (!config.batch) return null;
  const { rows: [row] } = await c.query(`
    select exists(select 1 from pilot_order_versions v join store_orders o on o.id=v.order_id
                   where v.confirmed and o.delivery_date=$1 and o.store_id=$2) as production,
           exists(select 1 from order_documents where delivery_date=$1 and store_id=$2) as issued,
           exists(select 1 from store_delivery_writeoffs where delivery_date=$1
                  and (store_id is null or store_id=$2)) as posted`, [date, storeId]);
  if (row.production) return 'Заказ подтверждён для производства. Сверьте расхождения отдельно';
  if (row.posted) return 'По заказу уже проведено списание. Изменение заказа заблокировано';
  if (row.issued) return 'Документ уже выписан. Исправьте документ с указанием причины';
  return null;
}

export async function assertOpenOrder(c: PoolClient, date: string, storeId: number) {
  await lockDeliveryDate(c, date);
  const reason = await orderLockReason(c, date, storeId);
  if (reason) throw new ApiError(409, reason);
}

// Доступные на пилоте роли. Права проверяются на сервере независимо от кнопок клиента.
const officeActions = {
  read: true, receive: true, editOrder: true, delivery: true,
  price: false, count: false, reverse: false, approveLoss: false, correctDocument: false,
} as const;
type Action = keyof typeof officeActions;
export function accountingAccess(action: Action | ((body: Record<string, unknown>) => Action)): RequestHandler {
  return (req, res, next) => {
    if (!config.batch) return next();
    const name = typeof action === 'function' ? action(req.body ?? {}) : action;
    if (req.user && req.user.storeId == null && (req.user.isAdmin || officeActions[name])) return next();
    res.status(403).json({ error: 'Для этого действия недостаточно прав', action: name });
  };
}
