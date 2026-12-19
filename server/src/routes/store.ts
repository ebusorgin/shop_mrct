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
import { pool, tx } from '../db';
import { ApiError, wrap } from '../http';
import { auditTx } from '../services/audit';
import { assertOpenOrder } from '../services/accounting-guards';
import { requireStore } from '../services/auth';
import { orderArchive } from '../services/order-archive';
import { orderReport } from '../services/order-report';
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
  items: { packagingId: number; qty: number }[];
}

async function loadStoreOrder(storeId: number, deliveryDate: string): Promise<StoreOrderPayload | null> {
  const { rows } = await pool.query<StoreOrderPayload>(
    `select o.id, to_char(o.delivery_date, 'YYYY-MM-DD') as "deliveryDate", o.comment,
            o.updated_at as "updatedAt",
            coalesce(json_agg(json_build_object('packagingId', i.packaging_id, 'qty', i.qty)
                              order by i.packaging_id)
                     filter (where i.packaging_id is not null), '[]') as items
       from store_orders o
       left join store_order_items i on i.order_id = o.id
      where o.store_id = $1 and o.delivery_date = $2
      group by o.id`,
    [storeId, deliveryDate]
  );
  return rows[0] ?? null;
}

/** Позиции заказа из запроса: фасовка и целое количество упаковок 1…999. */
function orderItemsInput(value: unknown): { packagingId: number; qty: number }[] {
  if (!Array.isArray(value) || !value.length || value.length > 500) {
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
    const { documents } = await orderReport(date, storeId);
    const doc = documents[0];
    if (!doc) throw new ApiError(404, 'За эту дату нет документа');
    res.setHeader('Cache-Control', 'no-store');
    res.setHeader('Content-Type', 'application/pdf');
    res.setHeader('Content-Disposition', `attachment; filename="Otpremnica-${doc.number}.pdf"`);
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
    await ensureOrderableSkus(ids);

    await tx(async (client) => {
      await assertOpenOrder(client, deliveryDate, storeId);
      const { rows: [existing] } = await client.query(
        `select o.comment, (select jsonb_agg(jsonb_build_object('packagingId',i.packaging_id,'qty',i.qty)
            order by i.packaging_id) from store_order_items i where i.order_id=o.id) items
          from store_orders o where store_id=$1 and delivery_date=$2`, [storeId, deliveryDate]);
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
      await ensureOrderableSkus(ids, { client, lock: true });
      await client.query('delete from store_order_items where order_id = $1', [id]);
      for (const item of items) {
        await client.query(
          'insert into store_order_items (order_id, packaging_id, qty) values ($1, $2, $3)',
          [id, item.packagingId, item.qty]
        );
      }
      await auditTx(client, req.user, {
        action: existing ? 'update' : 'create', entity: 'store_order', entityId: id,
        title: `Заказ магазина на ${deliveryDate}`,
        details: { deliveryDate, storeId, before: existing ?? null, after: { comment, items },
          positions: items.length, packages: items.reduce((sum, item) => sum + item.qty, 0) },
      });
    });

    res.json({
      today,
      cutoffHours,
      deliveryDate,
      deadline: target.deadline,
      order: await loadStoreOrder(storeId, deliveryDate),
    });
  })
);
