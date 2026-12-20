/**
 * Сохранённые заказы магазинов с составом и итогами — общий источник для
 * офисного архива и истории заказов магазина. storeId = null — все магазины.
 * В ответе также будущие даты доставки: по ним календарь показывает дни,
 * на которые заказа ещё нет.
 */
import { accountingLines } from './accounting-lines';
import { config } from '../config';
import { pool } from '../db';
import { deliveryWindows } from './order-window';
import { reportQuantity, type Dimension, type PriceBasis, type ReportUnit } from './order-report';

/** Будущая дата доставки: open — приём заказа ещё не закрыт. */
export interface UpcomingDelivery {
  date: string;
  open: boolean;
}

/** Позиция заказа с количеством в единицах отчёта-отгрузки. */
interface ArchiveItem {
  packagingId: number;
  qty: number;
  qtyBase: number;
  priceBasis: PriceBasis;
  dimension: Dimension;
  /** Количество и единица ровно как в строке Otpremnica: кг/л/шт/порц. */
  reportQty: number;
  reportUnit: ReportUnit;
  /** Цена строки в единицах отчёта (из слепка на дату доставки) и сумма строки. */
  price: number;
  sum: number;
}

interface ArchiveOrderRow {
  items: ArchiveItem[];
  [key: string]: unknown;
}

export interface OrderArchivePayload {
  today: string;
  orders: unknown[];
  upcoming: UpcomingDelivery[];
}

export async function orderArchive(storeId: number | null): Promise<OrderArchivePayload> {
  const [{ rows: orders }, windows] = await Promise.all([
    pool.query<ArchiveOrderRow>(
      `select o.id,
              to_char(o.delivery_date, 'YYYY-MM-DD') as "deliveryDate",
              o.store_id as "storeId", s.code as "storeCode", s.name as "storeName",
              o.comment,
              o.created_at as "createdAt", o.updated_at as "updatedAt",
              coalesce(bool_or(i.issued),false) as issued,
              ${config.batch ? 'exists(select 1 from pilot_order_versions v where v.order_id=o.id and v.confirmed) as confirmed,' : ''}
              coalesce(sum(i.qty), 0)::int as packages,
              count(i.packaging_id)::int as positions,
              coalesce(sum(case when i.code = 'г' then i.qty * i.qty_base else 0 end), 0)::float8 as "weightG",
              coalesce(json_agg(json_build_object(
                         'packagingId', i.packaging_id,
                         'qty', i.qty,
                         'cardName', i.name,
                         'cardNameEn', coalesce(nullif(i.name_en, ''), i.name),
                         'cardNameSr', coalesce(nullif(i.name_sr, ''), i.name),
                         'packagingName', i.pack_name,
                         'qtyBase', i.qty_base::float8,
                         'unitCode', i.code,
                         'priceBasis', i.price_basis,
                         'dimension', i.dimension,
                         'price', i.price::float8,
                         'catalogId', i.catalog_id,
                         'catalogName', i.catalog_name,
                         'catalogIcon', c.icon,
                         'catalogColor', i.catalog_color
                       ) order by coalesce(c.position, 999999), i.name, i.qty_base)
                       filter (where i.packaging_id is not null), '[]') as items
         from store_orders o
         join stores s on s.id = o.store_id
         left join ${accountingLines()}
         left join product_catalogs c on c.id=i.catalog_id
        where $1::int is null or o.store_id = $1
        group by o.id, s.code, s.name
        order by o.delivery_date desc, s.code`,
      [storeId]
    ),
    deliveryWindows(pool, storeId),
  ]);
  return {
    today: windows.today,
    // Единицы показа — те же, что в документе: база цены фасовки.
    orders: orders.map((order) => {
      const items = order.items.map((item) => {
        const { unit, qty } = reportQuantity(item.qty, item.qtyBase, item.priceBasis, item.dimension);
        const sum = Math.round(qty * item.price * 100) / 100;
        return { ...item, reportQty: qty, reportUnit: unit, sum };
      });
      const total = Math.round(items.reduce((acc, item) => acc + item.sum, 0) * 100) / 100;
      return { ...order, items, total };
    }),
    upcoming: windows.windows.map(({ date, open }) => ({ date, open })),
  };
}
