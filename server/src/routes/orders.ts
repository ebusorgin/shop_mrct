/**
 * Архив заказов магазинов для офиса.
 *
 *   GET /api/orders/archive — все сохранённые заказы с составом и итогами,
 *                             свежие даты доставки первыми.
 */
import { keepOrder, pendingConflicts } from '../services/order-comparison';
import { importOrderHistory } from '../services/order-history';
import { Router } from 'express';
import type { Request } from 'express';
import { ZipArchive } from 'archiver';
import { tx } from '../db';
import { config } from '../config';
import { accountingAccess, assertOpenOrder } from '../services/accounting-guards';
import type { PoolClient } from 'pg';
import { ApiError, wrap } from '../http';
import { recordOrderVersion, checkEditVersion, editVersionSql } from '../services/order-version';
import { auditTx } from '../services/audit';
import { orderArchive } from '../services/order-archive';
import { orderReport, VAT_RATE, parseReportOverrides, applyReportOverrides, safeReportFileName, type ReportLine } from '../services/order-report';
import { updateIssuedDocument, type IssuedLineChange } from '../services/order-documents';
import { requireAdmin } from '../services/auth';
import { createReportPdf } from '../services/order-report-pdf';
import {
  deliveryWriteoffPreview,
  deliveryWriteoffStatus,
  postDeliveryWriteoff,
} from '../services/delivery-writeoff';

export const ordersRouter = Router();

// Только сохранённая копия листов, без Google API. На пилоте сравнение обязательно.
if (config.batch) {
  ordersRouter.post('/history', requireAdmin, wrap(async (req, res) => {
    const { date, token } = req.body ?? {};
    if (typeof date !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(date)) throw new ApiError(400, 'Выберите дату');
    if (token !== undefined && typeof token !== 'string') throw new ApiError(400, 'Сначала сравните лист');
    res.json(await importOrderHistory([date], { actor: req.user, preview: token === undefined, expected: token }));
  }));
  ordersRouter.get('/history/conflicts', requireAdmin, wrap(async (_req, res) => {
    res.json((await pendingConflicts()).rows);
  }));
  ordersRouter.post('/history/conflicts/:id/keep', requireAdmin, wrap(async (req, res) => {
    await keepOrder(String(req.params.id), String(req.body?.reason ?? ''), req.user, req.body?.version);
    res.json({ ok: true });
  }));
}

async function editableOrder(client: PoolClient, orderId: number) {
  const { rows: [order] } = await client.query(
    `select delivery_date::text as date, store_id, delivery_date<current_date as past, line_order
       from store_orders where id=$1`, [orderId]);
  if (!order) throw new ApiError(404, 'Заказ не найден');
  await assertOpenOrder(client, order.date, order.store_id);
  if (order.past) throw new ApiError(409, 'Изменения прошедших заказов запрещены');
  return order;
}

ordersRouter.get(
  '/archive',
  wrap(async (_req, res) => {
    res.json(await orderArchive(null));
  })
);

/** Общие параметры отчёта: дата, магазин, база цены и ставка PDV. */
function parseReportQuery(req: Request): {
  date: string;
  storeId: number | null;
  priceMode: 'sale' | 'cost';
  vatRate: number;
  lang: 'ru' | 'en' | 'sr';
  sort: ReportSortKey | null;
  sortDir: 'asc' | 'desc';
} {
  const date = typeof req.query.date === 'string' ? req.query.date : '';
  const parsed = new Date(`${date}T00:00:00Z`);
  if (!/^\d{4}-\d{2}-\d{2}$/.test(date) || Number.isNaN(parsed.getTime()) || parsed.toISOString().slice(0, 10) !== date) {
    throw new ApiError(400, 'date: требуется дата в формате YYYY-MM-DD');
  }
  const rawStore = req.query.storeId;
  const storeId = rawStore === undefined || rawStore === '' ? null : Number(rawStore);
  if (storeId !== null && (!Number.isInteger(storeId) || storeId <= 0)) {
    throw new ApiError(400, 'storeId: требуется целое положительное число');
  }
  const rawPrice = req.query.price;
  if (rawPrice !== undefined && rawPrice !== 'sale' && rawPrice !== 'cost') {
    throw new ApiError(400, 'price: ожидается sale или cost');
  }
  const rawVat = req.query.vat;
  let vatRate = VAT_RATE;
  if (rawVat !== undefined && rawVat !== '') {
    const n = Number(rawVat);
    if (!Number.isFinite(n) || n < 0 || n > 100) throw new ApiError(400, 'vat: ожидается число 0…100');
    vatRate = n;
  }
  return {
    date,
    storeId,
    priceMode: rawPrice === 'cost' ? 'cost' : 'sale',
    vatRate,
    lang: parseLang(req.query.lang),
    sort: parseSort(req.query.sort),
    sortDir: req.query.sortDir === 'desc' ? 'desc' : 'asc',
  };
}

/** Ключ сортировки строк документа (как в Excel). */
type ReportSortKey = 'name' | 'unit' | 'qty' | 'price' | 'rate' | 'vat' | 'gross';
const SORT_KEYS: ReportSortKey[] = ['name', 'unit', 'qty', 'price', 'rate', 'vat', 'gross'];

function parseSort(raw: unknown): ReportSortKey | null {
  if (raw === undefined || raw === '') return null;
  if (typeof raw !== 'string' || !(SORT_KEYS as string[]).includes(raw)) {
    throw new ApiError(400, 'sort: ожидается name, unit, qty, price, rate, vat или gross');
  }
  return raw as ReportSortKey;
}

/** Сортировка строк документа для PDF — та же логика, что в таблице Excel. */
function sortLines(lines: ReportLine[], sort: ReportSortKey, dir: 'asc' | 'desc'): ReportLine[] {
  const sign = dir === 'asc' ? 1 : -1;
  const value = (line: ReportLine): string | number => {
    switch (sort) {
      case 'name':
        return line.name;
      case 'unit':
        return line.unit;
      case 'qty':
        return line.qty;
      case 'price':
        return line.price;
      case 'rate':
        return line.vatRate;
      case 'vat':
        return line.vat;
      case 'gross':
        return line.gross;
    }
  };
  return [...lines].sort((a, b) => {
    const va = value(a);
    const vb = value(b);
    if (typeof va === 'number' && typeof vb === 'number') return (va - vb) * sign;
    return String(va).localeCompare(String(vb), 'ru', { sensitivity: 'base' }) * sign;
  });
}

/** Язык названий позиций в отчёте: sr (по умолчанию), ru, en. */
function parseLang(raw: unknown): 'ru' | 'en' | 'sr' {
  if (raw === undefined || raw === '' || raw === 'sr') return 'sr';
  if (raw === 'ru' || raw === 'en') return raw;
  throw new ApiError(400, 'lang: ожидается sr, ru или en');
}

/** Предпросмотр отчёта-отгрузки: ?date=YYYY-MM-DD&storeId=&price=sale|cost (без storeId — все магазины). */
ordersRouter.get(
  '/report',
  accountingAccess('read'),
  wrap(async (req, res) => {
    const { date, storeId, priceMode, vatRate, lang } = parseReportQuery(req);
    res.json(await orderReport(date, storeId, priceMode, vatRate, lang, true));
  })
);

/**
 * PUT /api/orders/report/lines — правка уже выписанного документа (только админ).
 * Каждая правка требует причины и попадает в журнал: кто, что и когда поменял.
 */
ordersRouter.put(
  '/report/lines',
  requireAdmin,
  accountingAccess('correctDocument'),
  wrap(async (req, res) => {
    const body = (req.body ?? {}) as { date?: unknown; storeId?: unknown; reason?: unknown; lines?: unknown };
    const date = String(body.date ?? '');
    const parsed = new Date(`${date}T00:00:00Z`);
    if (!/^\d{4}-\d{2}-\d{2}$/.test(date) || Number.isNaN(parsed.getTime()) || parsed.toISOString().slice(0, 10) !== date) {
      throw new ApiError(400, 'date: требуется дата в формате YYYY-MM-DD');
    }
    const storeId = Number(body.storeId);
    if (!Number.isInteger(storeId) || storeId <= 0) throw new ApiError(400, 'storeId: требуется целое положительное число');
    const reason = String(body.reason ?? '').trim();
    if (!reason) throw new ApiError(400, 'Укажите причину правки — она попадёт в журнал');
    if (!Array.isArray(body.lines) || !body.lines.length) throw new ApiError(400, 'Нет строк для правки');
    const changes: IssuedLineChange[] = (body.lines as unknown[]).map((raw) => {
      const l = (raw ?? {}) as { packagingId?: unknown; packQty?: unknown; price?: unknown; cost?: unknown };
      const packagingId = Number(l.packagingId);
      if (!Number.isInteger(packagingId) || packagingId <= 0) throw new ApiError(400, 'packagingId: целое положительное число');
      const num = (v: unknown): number | undefined => (v == null || v === '' ? undefined : Number(v));
      return { packagingId, packQty: num(l.packQty), price: num(l.price), cost: num(l.cost) };
    });
    const changed = await updateIssuedDocument({ deliveryDate: date, storeId, changes, reason, actor: req.user });
    res.json({ ok: true, changed });
  })
);

/**
 * GET /api/orders/report/pdf — документы даты в PDF.
 * Один документ отдаётся как PDF; несколько — zip-архивом по файлу на магазин.
 * Параметры те же, что у отчёта.
 */
ordersRouter.get(
  '/report/pdf',
  wrap(async (req, res) => {
    const { date, storeId, priceMode, vatRate, lang, sort, sortDir } = parseReportQuery(req);
    const overrides = parseReportOverrides(req.query.overrides);
    const { documents } = await orderReport(date, storeId, priceMode, vatRate, lang);
    if (!documents.length) throw new ApiError(404, 'За эту дату нет документов');
    applyReportOverrides(documents, overrides);
    if (sort) {
      for (const doc of documents) doc.lines = sortLines(doc.lines, sort, sortDir);
    }

    res.setHeader('Cache-Control', 'no-store');
    if (documents.length === 1) {
      // Единственный документ — прямо PDF, без лишней упаковки в архив.
      const doc = documents[0];
      res.setHeader('Content-Type', 'application/pdf');
      res.setHeader('Content-Disposition', `attachment; filename="${safeReportFileName(`Otpremnica-${doc.number}.pdf`)}"`);
      const pdf = createReportPdf(doc);
      pdf.pipe(res);
      pdf.end();
      return;
    }

    const fileName = storeId == null ? `otpremnice-${date}.zip` : `otpremnica-${date}-store${storeId}.zip`;
    res.setHeader('Content-Type', 'application/zip');
    res.setHeader('Content-Disposition', `attachment; filename="${safeReportFileName(fileName)}"`);

    const archive = new ZipArchive({ zlib: { level: 9 } });
    archive.on('warning', () => undefined);
    archive.on('error', (e: Error) => res.destroy(e));
    archive.pipe(res);
    for (const doc of documents) {
      const pdf = createReportPdf(doc);
      archive.append(pdf, { name: safeReportFileName(`Otpremnica-${doc.number}.pdf`) });
      pdf.end();
    }
    await archive.finalize();
  })
);

/**
 * PUT /api/orders/report/order — сохранить ручной порядок строк документа.
 * Body: { orderId, packagingIds: number[] } — id фасовок в новом порядке.
 * Порядок живёт у заказа (магазин + дата доставки) и не влияет на другие отчёты.
 */
ordersRouter.put(
  '/report/order',
  accountingAccess('editOrder'),
  wrap(async (req, res) => {
    const raw = (req.body ?? {}) as Record<string, unknown>;
    const orderId = Number(raw.orderId);
    if (!Number.isInteger(orderId) || orderId <= 0) {
      throw new ApiError(400, 'orderId: требуется целое положительное число');
    }
    if (!Array.isArray(raw.packagingIds)) {
      throw new ApiError(400, 'packagingIds: требуется массив id фасовок');
    }
    const ids = raw.packagingIds.map((id) => Number(id));
    if (
      !ids.length ||
      ids.length > 1000 ||
      ids.some((id) => !Number.isInteger(id) || id <= 0) ||
      new Set(ids).size !== ids.length
    ) {
      throw new ApiError(400, 'packagingIds: ожидается непустой список уникальных id');
    }

    const final = await tx(async client => {
      const order = await editableOrder(client, orderId);
      const { rows } = await client.query<{ id: number }>(
        'select packaging_id as id from store_order_items where order_id = $1 order by packaging_id', [orderId]);
      const actual = new Set(rows.map(r => r.id));
      if (actual.size !== ids.length || ids.some(id => !actual.has(id))) {
        throw new ApiError(409, 'Состав заказа изменился. Обновите отчёт');
      }
      await client.query('update store_orders set line_order=$2::int[] where id=$1', [orderId, ids]);
      await auditTx(client, req.user, { action: 'update', entity: 'store_order', entityId: orderId,
        title: 'Порядок позиций отчёта-отгрузки', details: { before: order.line_order, after: ids } });
      return ids;
    });
    res.json({ ok: true, packagingIds: final });
  })
);

/**
 * PUT /api/orders/report/line — изменить количество позиции прямо в заказе.
 * Body: { orderId, packagingId, qty } — qty в упаковках (целое 1…999).
 * Офис правит ошибку магазина: строка заказа перезаписывается, отчёт
 * пересчитывается заново на клиенте.
 */
ordersRouter.put(
  '/report/line',
  accountingAccess('editOrder'),
  wrap(async (req, res) => {
    const raw = (req.body ?? {}) as Record<string, unknown>;
    const orderId = Number(raw.orderId);
    const packagingId = Number(raw.packagingId);
    const qty = Number(raw.qty);
    if (!Number.isInteger(orderId) || orderId <= 0) {
      throw new ApiError(400, 'orderId: требуется целое положительное число');
    }
    if (!Number.isInteger(packagingId) || packagingId <= 0) {
      throw new ApiError(400, 'packagingId: требуется целое положительное число');
    }
    if (!Number.isInteger(qty) || qty < 1 || qty > 999) {
      throw new ApiError(400, 'qty: количество упаковок — целое число от 1 до 999');
    }

    await tx(async client => {
      await editableOrder(client, orderId);
      const { rows: [item] } = await client.query(config.batch ?
        `select i.qty,${editVersionSql} as "orderVersion" from store_orders o
           left join store_order_items i on i.order_id=o.id and i.packaging_id=$2
          where o.id=$1 for update of o` :
        'select qty from store_order_items where order_id=$1 and packaging_id=$2 for update', [orderId, packagingId]);
      checkEditVersion(raw.orderVersion, item?.orderVersion, {qty:item?.qty ?? 0});
      if (item?.qty == null) throw new ApiError(404, 'Позиции нет в этом заказе');
      if (Number(item.qty) === qty) return;
      await client.query('update store_order_items set qty=$3 where order_id=$1 and packaging_id=$2', [orderId, packagingId, qty]);
      await recordOrderVersion(client,orderId,'office',req.user);
      await client.query('update store_orders set updated_at=now(), updated_by=$2 where id=$1', [orderId, req.user?.id ?? null]);
      await auditTx(client, req.user, { action: 'update', entity: 'store_order', entityId: orderId,
        title: 'Количество позиции отчёта-отгрузки', details: { packagingId, before: item.qty, after: qty } });
    });
    res.json({ ok: true, orderId, packagingId, qty });
  })
);

// ---------- Ручное списание склада по доставке ----------
// Пока только по кнопке (автоматику не включаем): офис открывает дату доставки,
// видит предпросмотр сырья по техкартам и подтверждает списание.

function writeoffDate(value: unknown): string {
  const date = typeof value === 'string' ? value : '';
  return date;
}

function writeoffStore(value: unknown): number | null {
  if (value === undefined || value === null || value === '') return null;
  const n = Number(value);
  if (!Number.isInteger(n) || n <= 0) throw new ApiError(400, 'storeId: требуется целое положительное число');
  return n;
}

/** Списания на дату: бейдж «уже списано» в архиве. */
ordersRouter.get(
  '/delivery-writeoff/status',
  wrap(async (req, res) => {
    res.json(await deliveryWriteoffStatus(writeoffDate(req.query.date)));
  })
);

/** Что уйдёт со склада по заказам даты: строки сырья и стоимость по средней. */
ordersRouter.get(
  '/delivery-writeoff/preview',
  wrap(async (req, res) => {
    res.json(await deliveryWriteoffPreview(writeoffDate(req.query.date), writeoffStore(req.query.storeId)));
  })
);

/** Подтверждение: движения writeoff по средней себестоимости. Повтор на дату/магазин запрещён. */
ordersRouter.post(
  '/delivery-writeoff',
  accountingAccess('delivery'),
  wrap(async (req, res) => {
    const raw = (req.body ?? {}) as Record<string, unknown>;
    const key = req.get('Idempotency-Key');
    if (config.batch && !key) throw new ApiError(400, 'Для списания нужен ключ операции. Обновите страницу');
    if (config.batch && !raw.version) throw new ApiError(409,'Сначала откройте актуальный расчёт');
    const result = await postDeliveryWriteoff(
      writeoffDate(raw.date),
      writeoffStore(raw.storeId),
      req.user,
      typeof raw.note === 'string' ? raw.note.slice(0, 500) : '', tx, key, config.batch ? String(raw.version) : undefined
    );
    res.status(201).json(result);
  })
);
