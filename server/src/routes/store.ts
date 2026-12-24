/**
 * API магазинного сотрудника: он видит только свою точку.
 *
 *   GET /api/store — карточка своей точки (только просмотр: данные заполняет офис)
 *   GET /api/store/order-catalog — продукция производства для оформления заказа
 *   GET /api/store/orders/current — выбранный заказ (?date=YYYY-MM-DD) и окно приёма
 *   PUT /api/store/orders/current — сохранить/изменить заказ до срока приёма
 *   GET /api/store/orders/archive — история заказов своей точки по датам доставки
 *   GET /api/store/orders/report — отчёт-отгрузка своей точки за дату доставки
 *   GET /api/store/orders/report/pdf — тот же отчёт файлом PDF (Otpremnica-<номер>.pdf)
 */
import { Router } from 'express';
import type { PoolClient } from 'pg';
import { config } from '../config';
import { pool, tx } from '../db';
import { ApiError, wrap } from '../http';
import { checkEditVersion, editVersionSql, recordOrderVersion } from '../services/order-version';
import { auditTx } from '../services/audit';
import { assertOpenOrder } from '../services/accounting-guards';
import { requireStore } from '../services/auth';
import { orderArchive } from '../services/order-archive';
import { orderReport, parseReportOverrides, applyReportOverrides, safeReportFileName } from '../services/order-report';
import { createReportPdf } from '../services/order-report-pdf';
import { deliveryWindows } from '../services/order-window';
import { ensureOrderableSkus, storeOrderCatalog } from '../services/store-catalog';

export const storeRouter = Router();

const CARD_SQL = `
  select s.id, s.code, s.name, s.active, s.position,
         s.address, s.phone, s.email,
         s.contact_person as "contactPerson",
         s.opening_hours as "openingHours",
         s.pib, s.mbr, s.account_no as "accountNo", s.note
    from stores s where s.id = $1 and s.deleted_at is null`;

storeRouter.get(
  '/',
  requireStore,
  wrap(async (req, res) => {
    const storeId = req.user?.storeId as number;
    const { rows } = await pool.query(CARD_SQL, [storeId]);
    if (!rows.length) throw new ApiError(404, 'Магазин не найден');
    res.json(rows[0]);
  })
);

/**
 * Продукция производства для формы заказа магазина: по строке на фасовку
 * (название техкарты + фасовка, вес упаковки, минимальный заказ), каталог.
 */
storeRouter.get(
  '/order-catalog',
  requireStore,
  wrap(async (_req, res) => {
    res.json(await storeOrderCatalog());
  })
);

/** Заказ точки на конкретную дату доставки; null — заказа ещё нет. */
interface StoreOrderPayload {
  id: number;
  deliveryDate: string;
  comment: string;
  updatedAt: string;
  orderVersion?: string;
  confirmed?: boolean;
  items: { packagingId: number; qty: number; unavailable?: boolean }[];
}

async function loadStoreOrder(storeId: number, deliveryDate: string, db:PoolClient|typeof pool=pool): Promise<StoreOrderPayload | null> {
  const { rows } = await db.query<StoreOrderPayload>(
    `select o.id, to_char(o.delivery_date, 'YYYY-MM-DD') as "deliveryDate", o.comment,
            o.updated_at as "updatedAt",
            ${config.batch ? `${editVersionSql} as "orderVersion",
              exists(select 1 from pilot_order_versions v where v.order_id=o.id and v.confirmed) confirmed,` : ''}
            coalesce(json_agg(json_build_object('packagingId', i.packaging_id, 'qty', i.qty
                       ${config.batch ? `, 'unavailable', not coalesce(s.is_active and not s.archived,false),
                        'name',p.name,'qtyBase',s.qty_base,'unitCode',u.code` : ''})
                              order by i.packaging_id)
                     filter (where i.packaging_id is not null), '[]') as items
       from store_orders o
       left join store_order_items i on i.order_id = o.id
       ${config.batch ? `left join product_skus s on s.id=i.packaging_id
        left join products p on p.id=s.product_id left join units u on u.id=p.unit_id` : ''}
      where o.store_id = $1 and o.delivery_date = $2
      group by o.id`,
    [storeId, deliveryDate]
  );
  return rows[0] ?? null;
}

/** Позиции заказа из запроса: фасовка и целое количество упаковок 1…999. */
function orderItemsInput(value: unknown): { packagingId: number; qty: number }[] {
  if (!Array.isArray(value) || (!config.batch && !value.length) || value.length > 500) {
    throw new ApiError(400, 'Поле «items»: нужен непустой список позиций');
  }
  const seen = new Set<number>();
  return value.map((raw) => {
    const item = (raw ?? {}) as Record<string, unknown>;
    const packagingId = Number(item.packagingId);
    const qty = Number(item.qty);
    if (!Number.isInteger(packagingId) || packagingId <= 0) {
      throw new ApiError(400, 'Поле «packagingId»: нужен id фасовки');
    }
    if (seen.has(packagingId)) throw new ApiError(400, 'Позиция повторяется в заказе');
    if (!Number.isInteger(qty) || qty < 1 || qty > 999) {
      throw new ApiError(400, 'Количество: целое число упаковок от 1 до 999');
    }
    seen.add(packagingId);
    return { packagingId, qty };
  });
}

/** Недоступную строку можно сохранить как есть или явно снять. Отсутствие её
 * в каталоге не означает, что магазин отменил поставку. */
function preserveUnavailable(items: StoreOrderPayload['items'], previous: StoreOrderPayload | null, removed:unknown) {
  const hidden = (previous?.items ?? []).filter(item=>item.unavailable);
  const remove = removed ?? [];
  if (!Array.isArray(remove) || remove.some(id=>!hidden.some(item=>item.packagingId===id))) {
    throw new ApiError(409,'Список недоступных фасовок изменился. Обновите заказ');
  }
  for (const {packagingId,qty} of hidden) {
    const supplied = items.find(item=>item.packagingId===packagingId);
    if (supplied && (supplied.qty!==qty || remove.includes(packagingId)))
      throw new ApiError(409,'Недоступную фасовку можно только сохранить или снять');
    if (!supplied && !remove.includes(packagingId)) items.push({packagingId,qty});
  }
  if ((!items.length && !remove.length) || items.length>500)
    throw new ApiError(400,'Проверьте количество позиций заказа');
  return items.filter(i=>!hidden.some(h=>h.packagingId===i.packagingId)).map(i=>i.packagingId);
}

/** Заказ на выбранную дату доставки; без ?date= — на ближайшую с открытым приёмом. */
storeRouter.get(
  '/orders/current',
  requireStore,
  wrap(async (req, res) => {
    const storeId = req.user?.storeId as number;
    const requested = String(req.query['date'] ?? '').trim();
    const { today, cutoffHours, windows } = await deliveryWindows(pool, storeId);
    const target = requested
      ? windows.find((window) => window.date === requested)
      : windows.find((window) => window.open);
    if (requested && !target) throw new ApiError(404, 'На выбранную дату доставки нет');
    const order = target ? await loadStoreOrder(storeId, target.date) : null;
    res.json({
      today,
      cutoffHours,
      deliveryDate: target?.date ?? null,
      deadline: target?.deadline ?? null,
      order,
    });
  })
);

/** История заказов своей точки: только чтение, свежие даты доставки первыми. */
storeRouter.get(
  '/orders/archive',
  requireStore,
  wrap(async (req, res) => {
    const storeId = req.user?.storeId as number;
    res.json(await orderArchive(storeId));
  })
);

/**
 * Отчёт-отгрузка своей точки за дату доставки (Otpremnica).
 * Магазин видит только собственный документ: storeId берём из сессии.
 */
storeRouter.get(
  '/orders/report',
  requireStore,
  wrap(async (req, res) => {
    const storeId = req.user?.storeId as number;
    const date = typeof req.query['date'] === 'string' ? req.query['date'] : '';
    const parsed = new Date(`${date}T00:00:00Z`);
    if (!/^\d{4}-\d{2}-\d{2}$/.test(date) || Number.isNaN(parsed.getTime()) || parsed.toISOString().slice(0, 10) !== date) {
      throw new ApiError(400, 'date: требуется дата в формате YYYY-MM-DD');
    }
    res.json(await orderReport(date, storeId));
  })
);

/**
 * PDF своей Otpremnica за дату доставки: файл Otpremnica-<номер>.pdf.
 * Магазин видит только собственный документ — storeId берём из сессии.
 */
storeRouter.get(
  '/orders/report/pdf',
  requireStore,
  wrap(async (req, res) => {
    const storeId = req.user?.storeId as number;
    const date = typeof req.query['date'] === 'string' ? req.query['date'] : '';
    const parsed = new Date(`${date}T00:00:00Z`);
    if (!/^\d{4}-\d{2}-\d{2}$/.test(date) || Number.isNaN(parsed.getTime()) || parsed.toISOString().slice(0, 10) !== date) {
      throw new ApiError(400, 'date: требуется дата в формате YYYY-MM-DD');
    }
    const overrides = parseReportOverrides(req.query.overrides);
    const { documents } = await orderReport(date, storeId);
    applyReportOverrides(documents, overrides);
    const doc = documents[0];
    if (!doc) throw new ApiError(404, 'За эту дату нет документа');
    res.setHeader('Cache-Control', 'no-store');
    res.setHeader('Content-Type', 'application/pdf');
    res.setHeader('Content-Disposition', `attachment; filename="${safeReportFileName(`Otpremnica-${doc.number}.pdf`)}"`);
    const pdf = createReportPdf(doc);
    pdf.pipe(res);
    pdf.end();
  })
);

/**
 * Сохранить заказ на выбранную дату. До срока приёма заказ можно менять
 * сколько угодно раз: заказ обновляется на месте, состав позиций заменяется целиком.
 */
storeRouter.put(
  '/orders/current',
  requireStore,
  wrap(async (req, res) => {
    const storeId = req.user?.storeId as number;
    const raw = (req.body ?? {}) as Record<string, unknown>;
    const deliveryDate = String(raw.deliveryDate ?? '');
    const comment = String(raw.comment ?? '').trim().slice(0, 1000);
    const items = orderItemsInput(raw.items);

    const { today, cutoffHours, windows } = await deliveryWindows(pool, storeId);
    const target = windows.find((window) => window.date === deliveryDate);
    if (!target) throw new ApiError(409, 'На выбранную дату доставки нет');
    if (!target.open) throw new ApiError(409, 'Срок приёма заказа на эту дату закрыт');

    const ids = items.map((item) => item.packagingId);
    if (!config.batch) await ensureOrderableSkus(ids);

    const saved = await tx(async (client) => {
      await assertOpenOrder(client, deliveryDate, storeId);
      if (config.batch) {
        // Зафиксировать доступность уже заказанных фасовок до принятия решения об удалении.
        await client.query(`select k.id from product_skus k join store_order_items i on k.id=i.packaging_id
          join store_orders o on i.order_id=o.id where o.store_id=$1 and o.delivery_date=$2
          order by k.id for share of k`,[storeId,deliveryDate]);
      }
      const existing = await loadStoreOrder(storeId,deliveryDate,client);
      checkEditVersion(raw.orderVersion,existing?.orderVersion,{current:existing});
      const activeIds = config.batch ? preserveUnavailable(items,existing,raw.removedUnavailable) : ids;
      const { rows } = await client.query<{ id: number }>(
        `insert into store_orders (store_id, delivery_date, comment, created_by, updated_by)
         values ($1, $2, $3, $4, $4)
         on conflict (store_id, delivery_date) do update
           set comment = excluded.comment, updated_at = now(), updated_by = excluded.updated_by
         returning id`,
        [storeId, deliveryDate, comment, req.user?.id ?? null]
      );
      const id = rows[0].id;
      // Повторная проверка внутри транзакции: фасовку могли снять с продажи
      // или удалить между предварительной проверкой и вставкой строк.
      await ensureOrderableSkus(activeIds, { client, lock: true });
      await client.query('delete from store_order_items where order_id = $1', [id]);
      for (const item of items) {
        await client.query(
          'insert into store_order_items (order_id, packaging_id, qty) values ($1, $2, $3)',
          [id, item.packagingId, item.qty]
        );
      }
      await recordOrderVersion(client,id,'store',req.user);
      await auditTx(client, req.user, {
        action: existing ? 'update' : 'create', entity: 'store_order', entityId: id,
        title: `Заказ магазина на ${deliveryDate}`,
        details: { deliveryDate, storeId, before: existing && {comment:existing.comment,items:existing.items}, after: { comment, items },
          positions: items.length, packages: items.reduce((sum, item) => sum + item.qty, 0) },
      });
      return loadStoreOrder(storeId,deliveryDate,client);
    });

    res.json({
      today,
      cutoffHours,
      deliveryDate,
      deadline: target.deadline,
      order: saved,
    });
  })
);
