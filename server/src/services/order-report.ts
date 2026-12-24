/**
 * Отчёт-отгрузка (Otpremnica) по сохранённым заказам магазинов за дату доставки.
 * Цена фасовки хранится за выбранную базу: кг/л/шт, порцию (упаковку) или штуку;
 * ставка PDV задаётся параметром отчёта (по умолчанию 20 %).
 * storeId = null — документы по всем магазинам, у которых есть заказ на дату.
 */
import { config } from '../config';
import { ApiError } from '../http';
import { editVersionSql } from './order-version';
import { pool } from '../db';
import { ensureDeliveryDocNumbers } from './order-numbering';
import { sheetLineOrderForDate } from './google-sheet';
import { packagingLabel, packagingWeight } from './packagings';
import { productionSettings, type ProductionSettings } from './settings';
import { loadIssuedDocuments, type IssuedDocument } from './order-documents';
import { reportQuantity, type Dimension, type PriceBasis, type ReportUnit } from './order-report-units';

export { reportQuantity } from './order-report-units';
export type { ReportUnit, PriceBasis, Dimension } from './order-report-units';

export const VAT_RATE = 20;

export interface ReportSupplier {
  name: string;
  address: string;
  pib: string;
  mbr: string;
  account: string;
}

/** Реквизиты поставщика — наши собственные, из вкладки «Реквизиты производства». */
export function reportSupplier(prod: ProductionSettings): ReportSupplier {
  return {
    name: prod.name,
    address: prod.siteAddress || prod.address,
    pib: prod.pib,
    mbr: prod.mb,
    account: prod.accounts[0] ?? '',
  };
}

export interface ReportLine {
  /** Партии погрузки из зафиксированной накладной. Количество всегда в упаковках. */
  batches?: { batchId: number; qty: number; expiresOn: string; label: string }[];
  /** id фасовки — стабильный ключ строки для ручного порядка (в печать не выводится). */
  packagingId: number;
  /** id рецептуры (узла карты производства) — для быстрого перехода в редактор. */
  nodeId: number;
  name: string;
  unit: ReportUnit;
  qty: number;
  /** Количество упаковок в заказе — то, что редактируется и хранится в строке заказа. */
  packQty: number;
  price: number;
  vatRate: number;
  net: number;
  vat: number;
  gross: number;
  /** Себестоимость единицы отчёта — только для офиса (маржа). */
  cost?: number;
  /** Себестоимость строки — только для офиса (маржа). */
  costTotal?: number;
  /** Вес строки в кг (для объёма 1 л = 1 кг); 0 — для штучных без веса. */
  weightKg: number;
  /** Каталог рецептуры — для разбивки экономики отчёта по категориям. */
  categoryId: number | null;
  categoryName: string;
  categoryColor: string;
  /** Порядок каталога — вкладки категорий идут как в рецептурах. */
  categoryPosition: number;
}

export interface ReportDoc {
  orderVersion?: string;
  /** id заказа магазина — по нему сохраняется ручной порядок строк. */
  orderId: number;
  /** Магазин документа (для фильтра в шапке отчёта). */
  storeId: number;
  number: string;
  deliveryDate: string;
  /** Момент сохранения заказа — время в шапке документа. */
  savedAt: string;
  supplier: ReportSupplier;
  buyer: { name: string; address: string; pib: string; mbr: string; account: string };
  lines: ReportLine[];
  net: number;
  vat: number;
  gross: number;
  /** Общий вес документа в кг. */
  weightKg: number;
  /** Ставка PDV, применённая к строкам документа, %. */
  vatRate: number;
  /** По какой цене построен документ: продажная или себестоимость. */
  priceMode: ReportPriceMode;
  /** Момент фиксации; null — документ ещё не выписан и показывает живые данные. */
  issuedAt?: string | null;
  editedAt?: string | null;
  editedLogin?: string | null;
  editReason?: string | null;
}

/** Цена в документе: продажная (как в каталоге) или себестоимость из техкарты. */
export type ReportPriceMode = 'sale' | 'cost';

/** Временные правки шапки для печати/PDF: в БД не сохраняются. */
export interface ReportOverride {
  number?: string;
  date?: string;
}

export function parseReportOverrides(raw: unknown): Record<number, ReportOverride> {
  if (raw === undefined || raw === '') return {};
  if (typeof raw !== 'string') throw new ApiError(400, 'overrides: ожидается JSON');
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    throw new ApiError(400, 'overrides: некорректный JSON');
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new ApiError(400, 'overrides: ожидается объект');
  }
  const result: Record<number, ReportOverride> = {};
  for (const [key, value] of Object.entries(parsed as Record<string, unknown>)) {
    const orderId = Number(key);
    if (!Number.isInteger(orderId) || orderId <= 0) throw new ApiError(400, 'overrides: неверный id заказа');
    if (!value || typeof value !== 'object' || Array.isArray(value)) {
      throw new ApiError(400, 'overrides: неверное значение');
    }
    const item: ReportOverride = {};
    const source = value as Record<string, unknown>;
    if (source.number !== undefined) {
      if (typeof source.number !== 'string') throw new ApiError(400, 'overrides.number: ожидается строка');
      const number = source.number.trim();
      if (!number || number.length > 60 || /[\u0000-\u001f\u007f]/.test(number)) {
        throw new ApiError(400, 'overrides.number: укажите номер до 60 символов');
      }
      item.number = number;
    }
    if (source.date !== undefined) {
      if (typeof source.date !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(source.date)) {
        throw new ApiError(400, 'overrides.date: ожидается дата YYYY-MM-DD');
      }
      const parsedDate = new Date(`${source.date}T00:00:00Z`);
      if (Number.isNaN(parsedDate.getTime()) || parsedDate.toISOString().slice(0, 10) !== source.date) {
        throw new ApiError(400, 'overrides.date: некорректная дата');
      }
      item.date = source.date;
    }
    if (Object.keys(item).length) result[orderId] = item;
  }
  return result;
}

export function applyReportOverrides(
  documents: ReportDoc[],
  overrides: Record<number, ReportOverride>
): void {
  for (const doc of documents) {
    const item = overrides[doc.orderId];
    if (!item) continue;
    if (item.number !== undefined) doc.number = item.number;
    if (item.date !== undefined) doc.deliveryDate = item.date;
  }
}

export function safeReportFileName(name: string): string {
  return name.replace(/[\\/:*?"<>|\u0000-\u001f\u007f]/g, '_');
}

interface ReportRow {
  orderVersion: string;
  orderId: number;
  packagingId: number;
  /** id рецептуры — строки отчёта ссылаются на карточку производства. */
  nodeId: number;
  /** Порядковый номер внутри года; null — старый заказ до введения нумерации. */
  docNo: string | null;
  /** Год номера; null у старых заказов без doc_no. */
  docYear: number | null;
  deliveryDate: string;
  savedAt: string;
  storeId: number;
  storeCode: string;
  storeName: string;
  storeAddress: string;
  storePib: string;
  storeMbr: string;
  storeAccount: string;
  cardName: string;
  cardNameEn: string;
  cardNameSr: string;
  /** Название варианта фасовки (обычно размер: «500 г») — выводится рядом с названием позиции. */
  packName: string | null;
  /** Базовая единица рецептуры — для подписи фасовки, если у неё нет названия. */
  unitCode: string;
  catalogId: number | null;
  catalogName: string | null;
  catalogColor: string | null;
  catalogPosition: number | null;
  qty: number;
  qtyBase: number;
  price: number;
  cost: number;
  priceBasis: PriceBasis;
  dimension: Dimension;
}

function round2(n: number): number {
  return Math.round((n + Number.EPSILON) * 100) / 100;
}

export type ReportLang = 'ru' | 'en' | 'sr';

function batchLabel(id: number, qty: number, expiresOn: string, lang: ReportLang): string {
  const date = expiresOn.split('-').reverse().join('.');
  if (lang === 'ru') return `Партия №${id} · ${qty} уп. · годен до ${date}`;
  if (lang === 'en') return `Batch #${id} · ${qty} ${qty === 1 ? 'pack' : 'packs'} · expires ${date}`;
  return `Serija br. ${id} · ${qty} pak. · rok upotrebe ${date}`;
}

function renderIssuedDocument(
  doc: IssuedDocument,
  priceMode: ReportPriceMode,
  lang: ReportLang,
  includeCost: boolean
): ReportDoc {
  const lines: ReportLine[] = doc.lines.map((l) => {
    const { unit, qty } = reportQuantity(l.packQty, l.qtyBase, l.priceBasis, l.dimension);
    const price = priceMode === 'cost' ? l.cost : l.price;
    const net = round2(qty * price);
    const rate = doc.vatRate;
    const vat = round2((net * rate) / 100);
    const weightKg = l.dimension === 'count' ? 0 : Math.round(l.packQty * l.qtyBase) / 1000;
    const cardName =
      lang === 'ru' ? l.name : lang === 'en' ? l.nameEn || l.name : l.nameSr || l.name;
    const packaging = l.packName?.trim() || packagingWeight(l.qtyBase, l.unitCode);
    const label = packagingLabel(cardName, packaging);
    const name = label === cardName ? label : label.replace(/\s+г$/, '');
    return {
      packagingId: l.packagingId,
      nodeId: l.nodeId,
      ...(l.batches?.length ? {
        batches: l.batches.map(({ batchId, qty, expiresOn }) => ({
          batchId, qty, expiresOn, label: batchLabel(batchId, qty, expiresOn, lang),
        })),
      } : {}),
      name,
      unit,
      qty,
      packQty: l.packQty,
      price,
      vatRate: rate,
      net,
      vat,
      gross: round2(net + vat),
      ...(includeCost ? { cost: l.cost, costTotal: round2(qty * l.cost) } : {}),
      weightKg,
      categoryId: l.categoryId,
      categoryName: l.categoryName,
      categoryColor: l.categoryColor,
      categoryPosition: l.categoryPosition,
    };
  });
  const net = round2(lines.reduce((a, l) => a + l.net, 0));
  const vat = round2(lines.reduce((a, l) => a + l.vat, 0));
  const gross = round2(lines.reduce((a, l) => a + l.gross, 0));
  const weightKg = Math.round(lines.reduce((a, l) => a + l.weightKg, 0) * 1000) / 1000;
  return {
    orderId: doc.orderId,
    storeId: doc.storeId,
    number: `${doc.docYear ?? doc.deliveryDate.slice(0, 4)}-${doc.docNo ?? doc.orderId}`,
    deliveryDate: doc.deliveryDate,
    savedAt: doc.issuedAt,
    supplier: doc.supplier,
    buyer: doc.buyer,
    lines,
    net,
    vat,
    gross,
    weightKg,
    vatRate: doc.vatRate,
    priceMode,
    issuedAt: doc.issuedAt,
    editedAt: doc.editedAt ?? null,
    editedLogin: doc.editedLogin ?? null,
    editReason: doc.editReason ?? null,
  };
}

export async function orderReport(
  deliveryDate: string,
  storeId: number | null,
  priceMode: ReportPriceMode = 'sale',
  vatRate: number = VAT_RATE,
  lang: ReportLang = 'sr',
  /** true — отдавать себестоимость строк (только офисный отчёт, для маржи). */
  includeCost = false
): Promise<{ documents: ReportDoc[]; pendingStoreIds?: number[] }> {
  // До выписки номера выстраиваются в порядке печати; после выписки заморожены
  // снапшотом order_documents (его делает планировщик в 23:59 дня доставки).
  await ensureDeliveryDocNumbers(deliveryDate);
  const supplier = reportSupplier(await productionSettings());
  const issued = await loadIssuedDocuments(deliveryDate, storeId);
  const fixed = issued.map(d => renderIssuedDocument(d, priceMode, lang, includeCost));
  if (fixed.length && (!config.batch || storeId != null)) return { documents: fixed };
  const issuedStores = new Set(issued.map(d => d.storeId));
  const { rows } = await pool.query<ReportRow>(
    `select o.id as "orderId",
            o.doc_no as "docNo",
            o.doc_year as "docYear",
            i.packaging_id as "packagingId",
            tc.id as "nodeId",
            to_char(o.delivery_date, 'YYYY-MM-DD') as "deliveryDate",
            o.updated_at as "savedAt", ${editVersionSql} as "orderVersion",
            s.id as "storeId", s.code as "storeCode", s.name as "storeName",
            s.address as "storeAddress", s.pib as "storePib",
            s.mbr as "storeMbr", s.account_no as "storeAccount",
            coalesce(tc.name, pk.name) as "cardName",
            coalesce(nullif(tc.name_en, ''), tc.name) as "cardNameEn",
            coalesce(nullif(tc.name_sr, ''), '') as "cardNameSr",
            pk.name as "packName",
            u.code as "unitCode",
            tc.catalog_id as "catalogId",
            pc.name as "catalogName",
            pc.color as "catalogColor",
            pc.position as "catalogPosition",
            i.qty, pk.qty_base::float8 as "qtyBase",
            pk.price::float8 as price,
            pk.cost_price::float8 as cost,
            pk.price_basis as "priceBasis",
            u.dimension as dimension
       from store_orders o
       join stores s on s.id = o.store_id
       join store_order_items i on i.order_id = o.id
       join product_skus pk on pk.id = i.packaging_id
       join products tc on tc.id = pk.product_id
       left join product_catalogs pc on pc.id = tc.catalog_id
       join units u on u.id = tc.unit_id
      where o.delivery_date = $1::date
        ${config.batch ? 'and not exists(select 1 from pilot_order_versions pv where pv.order_id=o.id and pv.confirmed)' : ''}
        and ($2::int is null or o.store_id = $2)
      order by s.code,
               coalesce(array_position(o.line_order, i.packaging_id), 2147483647),
               tc.name_sr nulls last, tc.name, pk.qty_base, i.qty`,
    [deliveryDate, storeId]
  );

  const docs = new Map<number, ReportDoc>();
  for (const r of rows) {
    if (issuedStores.has(r.storeId)) continue;
    let doc = docs.get(r.orderId);
    if (!doc) {
      doc = {
        orderId: r.orderId,
        storeId: r.storeId,
        // Номер — год и порядковый номер внутри года (2027-1, 2027-2…);
        // у старых заказов без номера остаётся прежний вид год-id.
        number: `${r.docYear ?? r.deliveryDate.slice(0, 4)}-${r.docNo ?? r.orderId}`,
        deliveryDate: r.deliveryDate,
        savedAt: r.savedAt,
        ...(config.batch ? { orderVersion:r.orderVersion } : {}),
        supplier,
        buyer: {
          name: r.storeName,
          address: r.storeAddress,
          pib: r.storePib,
          mbr: r.storeMbr,
          account: r.storeAccount,
        },
        lines: [],
        net: 0,
        vat: 0,
        gross: 0,
        weightKg: 0,
        vatRate,
        priceMode,
      };
      docs.set(r.orderId, doc);
    }
    const { unit, qty } = reportQuantity(r.qty, r.qtyBase, r.priceBasis, r.dimension);
    const price = priceMode === 'cost' ? r.cost : r.price;
    const net = round2(qty * price);
    const rate = vatRate;
    const vat = round2((net * rate) / 100);
    // Вес не зависит от базы цены: считаем по количеству упаковок и весу упаковки.
    // Объём переводим в кг условно 1 л = 1 кг; штучное без веса — 0.
    const weightKg = r.dimension === 'count' ? 0 : Math.round(r.qty * r.qtyBase) / 1000;
    const cardName =
      lang === 'ru'
        ? r.cardName
        : lang === 'en'
          ? r.cardNameEn || r.cardName
          : r.cardNameSr || r.cardName;
    // Фасовка рядом с названием позиции — как в каталоге заказов: «Салат · 500 г».
    // В бланке единица «г» у фасовки не нужна: выводим только размер — «Салат · 500».
    const packaging = r.packName?.trim() || packagingWeight(r.qtyBase, r.unitCode);
    const label = packagingLabel(cardName, packaging);
    const name = label === cardName ? label : label.replace(/\s+г$/, '');
    doc.lines.push({
      packagingId: r.packagingId,
      nodeId: r.nodeId,
      name,
      unit,
      qty,
      packQty: r.qty,
      price,
      vatRate: rate,
      net,
      vat,
      gross: round2(net + vat),
      ...(includeCost ? { cost: r.cost, costTotal: round2(qty * r.cost) } : {}),
      weightKg,
      categoryId: r.catalogId ?? null,
      categoryName: r.catalogName ?? '',
      categoryColor: r.catalogColor ?? '',
      categoryPosition: r.catalogPosition ?? 9999,
    });
    doc.net = round2(doc.net + net);
    doc.vat = round2(doc.vat + vat);
    doc.gross = round2(doc.gross + net + vat);
    doc.weightKg = Math.round((doc.weightKg + weightKg) * 1000) / 1000;
  }

  // Строгое правило: строки документа идут в порядке листа Excel за эту дату.
  // Позиции, которых в листе нет, остаются в конце в прежнем порядке.
  const sheetOrder = await sheetLineOrderForDate(deliveryDate);
  if (sheetOrder) {
    for (const doc of docs.values()) {
      doc.lines.sort((a, b) => {
        const pa = sheetOrder.get(a.packagingId) ?? Number.MAX_SAFE_INTEGER;
        const pb = sheetOrder.get(b.packagingId) ?? Number.MAX_SAFE_INTEGER;
        return pa - pb;
      });
    }
  }

  const documents = [...fixed, ...docs.values()];
  if (fixed.length) documents.sort((a, b) => a.number.localeCompare(b.number, 'en', { numeric: true }));
  if (config.batch) {
    // Подтверждённый заказ не подменяем черновиком. Для кабинета магазина
    // выборка ограничена ровно той же точкой, что и документы.
    const { rows: pending } = await pool.query<{store_id:number}>(`
      select o.store_id from store_orders o join pilot_order_versions v on v.order_id=o.id and v.confirmed
      where o.delivery_date=$1 and ($2::int is null or o.store_id=$2)
        and not exists(select 1 from order_documents d where d.order_id=o.id)
      order by o.store_id`, [deliveryDate, storeId]);
    if (pending.length) return { documents, pendingStoreIds: pending.map(p => p.store_id) };
  }
  return { documents };
}
