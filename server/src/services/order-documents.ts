/**
 * Выписанные документы-отгрузки (Otpremnica).
 *
 * Документ фиксируется в момент первой печати/построения отчёта: цены, себестоимость,
 * названия, фасовки, количество и реквизиты сохраняются в снапшот. Дальнейшие правки
 * справочника не меняют уже выписанный документ — он подписан.
 *
 * Склад и заказы не затрагиваются: это только фиксация вида документа.
 */
import type { PoolClient } from 'pg';
import { config } from '../config';
import { lockDeliveryDate } from './accounting-guards';
import { pool, tx } from '../db';
import { ApiError } from '../http';
import { auditTx, type Actor } from './audit';
import { productionSettings } from './settings';
import { ensureDeliveryDocNumbers, numberShipmentTx } from './order-numbering';
import { reportQuantity, type Dimension, type PriceBasis } from './order-report-units';

export interface IssuedSupplier {
  name: string;
  address: string;
  pib: string;
  mbr: string;
  account: string;
}

export interface IssuedBuyer {
  name: string;
  address: string;
  pib: string;
  mbr: string;
  account: string;
}

export interface IssuedLine {
  batches?: {batchId:number; qty:number; expiresOn:string}[];
  packagingId: number;
  nodeId: number;
  name: string;
  nameEn: string;
  nameSr: string;
  packName: string | null;
  unitCode: string;
  dimension: Dimension;
  priceBasis: PriceBasis;
  /** Упаковок в заказе. */
  packQty: number;
  qtyBase: number;
  price: number;
  cost: number;
  categoryId: number | null;
  categoryName: string;
  categoryColor: string;
  categoryPosition: number;
}

export interface IssuedDocument {
  id: number;
  deliveryDate: string;
  storeId: number;
  orderId: number;
  docNo: number | null;
  docYear: number | null;
  issuedAt: string;
  supplier: IssuedSupplier;
  buyer: IssuedBuyer;
  vatRate: number;
  lines: IssuedLine[];
  net: number;
  vat: number;
  gross: number;
  editedAt?: string | null;
  editedLogin?: string | null;
  editReason?: string | null;
}

const round2 = (n: number): number => Math.round((n + Number.EPSILON) * 100) / 100;

interface Row {
  order_id: number;
  doc_no: number | null;
  doc_year: number | null;
  store_id: number;
  store_name: string;
  store_address: string;
  store_pib: string;
  store_mbr: string;
  store_account: string;
  packaging_id: number;
  qty: number;
  node_id: number;
  name: string;
  name_en: string | null;
  name_sr: string | null;
  pack_name: string | null;
  unit_code: string;
  dimension: Dimension;
  price_basis: PriceBasis;
  qty_base: number;
  price: number;
  cost: number;
  catalog_id: number | null;
  catalog_name: string | null;
  catalog_color: string | null;
  catalog_position: number | null;
}

/** Выписать документ, если его ещё нет. Возвращает true, когда документ создан впервые. */
type IssueInput = {
  deliveryDate: string;
  storeId: number;
  supplier: IssuedSupplier;
  vatRate: number;
  actor?: Actor | null;
  /** Переопределение цен при восстановлении истории: skuId → {price, cost}. */
  overrides?: Record<number, { price: number; cost: number }>;
};
export async function issueOrderDocument(input:IssueInput):Promise<boolean> {
  return tx(client=>issueOrderTx(client,input));
}
async function isProduction(client:PoolClient,date:string,store:number) {
  return config.pilot && !!(await client.query(`select 1 from store_orders o join pilot_order_versions v on o.id=v.order_id
    where o.delivery_date=$1 and o.store_id=$2 and v.confirmed`, [date,store])).rowCount;
}
export async function issueOrderTx(client:PoolClient,input:IssueInput,actual?:IssuedLine[]):Promise<boolean> {
    await lockDeliveryDate(client, input.deliveryDate);
    if (!actual && await isProduction(client,input.deliveryDate,input.storeId)) return false;
    const exists = await client.query(
      'select 1 from order_documents where delivery_date = $1::date and store_id = $2',
      [input.deliveryDate, input.storeId]
    );
    if (exists.rows.length) return false;

    // Для фактической отгрузки все строки уже закреплены при подтверждении заказа.
    const { rows } = await client.query<Row>(
      actual ? `select o.id as order_id, o.doc_no, o.doc_year,
                s.id as store_id, s.name as store_name, coalesce(s.address,'') as store_address,
                coalesce(s.pib,'') as store_pib, coalesce(s.mbr,'') as store_mbr, coalesce(s.account_no,'') as store_account
           from store_orders o join stores s on s.id=o.store_id
          where o.delivery_date=$1::date and o.store_id=$2` :
      `select o.id as order_id, o.doc_no, o.doc_year,
              s.id as store_id, s.name as store_name, coalesce(s.address,'') as store_address,
              coalesce(s.pib,'') as store_pib, coalesce(s.mbr,'') as store_mbr, coalesce(s.account_no,'') as store_account,
              i.packaging_id, i.qty::float8 as qty,
              tc.id as node_id, tc.name, tc.name_en, tc.name_sr,
              pk.name as pack_name, u.code as unit_code, u.dimension,
              pk.price_basis, pk.qty_base::float8 as qty_base,
              pk.price::float8 as price, pk.cost_price::float8 as cost,
              tc.catalog_id, pc.name as catalog_name, pc.color as catalog_color, pc.position as catalog_position
         from store_orders o
         join stores s on s.id = o.store_id
         join store_order_items i on i.order_id = o.id
         join product_skus pk on pk.id = i.packaging_id
         join products tc on tc.id = pk.product_id
         join units u on u.id = tc.unit_id
         left join product_catalogs pc on pc.id = tc.catalog_id
        where o.delivery_date = $1::date and o.store_id = $2
        order by coalesce(array_position(o.line_order, i.packaging_id), 2147483647),
                 tc.name_sr nulls last, tc.name, pk.qty_base, i.qty`,
      [input.deliveryDate, input.storeId]
    );
    if (!rows.length) return false;

    const head = rows[0];
    if (config.pilot) {
      const number = await numberShipmentTx(client, input.deliveryDate, head.order_id);
      head.doc_year = number.doc_year;
      head.doc_no = number.doc_no;
    }
    const buyer: IssuedBuyer = {
      name: head.store_name,
      address: head.store_address,
      pib: head.store_pib,
      mbr: head.store_mbr,
      account: head.store_account,
    };
    const lines: IssuedLine[] = actual ?? rows.map((r) => {
      const override = input.overrides?.[Number(r.packaging_id)];
      return {
        packagingId: Number(r.packaging_id),
        nodeId: Number(r.node_id),
        name: r.name,
        nameEn: r.name_en ?? '',
        nameSr: r.name_sr ?? '',
        packName: r.pack_name,
        unitCode: r.unit_code,
        dimension: r.dimension,
        priceBasis: r.price_basis,
        packQty: Number(r.qty),
        qtyBase: Number(r.qty_base),
        price: override?.price ?? Number(r.price),
        cost: override?.cost ?? Number(r.cost),
        categoryId: r.catalog_id == null ? null : Number(r.catalog_id),
        categoryName: r.catalog_name ?? '',
        categoryColor: r.catalog_color ?? '',
        categoryPosition: r.catalog_position == null ? 9999 : Number(r.catalog_position),
      };
    });
    // Итоги фиксируем по продажным ценам — так документ выписан.
    let net = 0;
    let vat = 0;
    for (const l of lines) {
      const q = reportQuantity(l.packQty, l.qtyBase, l.priceBasis, l.dimension).qty;
      const lineNet = round2(q * l.price);
      net = round2(net + lineNet);
      vat = round2(vat + round2((lineNet * input.vatRate) / 100));
    }
    const inserted = await client.query<{ id: number }>(
      `insert into order_documents
         (delivery_date, store_id, order_id, doc_no, doc_year, vat_rate, supplier, buyer, lines, net, vat, gross, issued_by, issued_login)
       values ($1::date, $2, $3, $4, $5, $6, $7::jsonb, $8::jsonb, $9::jsonb, $10, $11, $12, $13, $14)
       on conflict (delivery_date, store_id) do nothing
       returning id`,
      [
        input.deliveryDate, input.storeId, head.order_id, head.doc_no, head.doc_year, input.vatRate,
        JSON.stringify(input.supplier), JSON.stringify(buyer), JSON.stringify(lines),
        net, vat, round2(net + vat), input.actor?.id ?? null, input.actor?.login ?? 'system',
      ]
    );
    if (!inserted.rows.length) return false;
    await auditTx(client, input.actor ?? null, {
      action: 'create',
      entity: 'store_order',
      entityId: Number(inserted.rows[0].id),
      title: `Otpremnica ${head.doc_year ?? input.deliveryDate.slice(0, 4)}-${head.doc_no ?? head.order_id} от ${input.deliveryDate} выписана`,
      details: { storeId: input.storeId, lines: lines.length, net, gross: round2(net + vat) },
    });
    return true;
}

interface DocRow {
  id: number;
  delivery_date: string;
  store_id: number;
  order_id: number;
  doc_no: number | null;
  doc_year: number | null;
  issued_at: Date;
  edited_at: Date | null;
  edited_login: string | null;
  edit_reason: string | null;
  vat_rate: number;
  supplier: IssuedSupplier;
  buyer: IssuedBuyer;
  lines: IssuedLine[];
}

/** Загрузить выписанные документы даты (все или одного магазина). */
export async function loadIssuedDocuments(deliveryDate: string, storeId: number | null): Promise<IssuedDocument[]> {
  const { rows } = await pool.query<DocRow>(
    `select id, to_char(delivery_date,'YYYY-MM-DD') as delivery_date, store_id, order_id, doc_no, doc_year,
            issued_at, edited_at, edited_login, edit_reason,
            vat_rate::float8 as vat_rate, supplier, buyer, lines
       from order_documents
      where delivery_date = $1::date and ($2::int is null or store_id = $2)
      order by store_id`,
    [deliveryDate, storeId]
  );
  return rows.map((r) => ({
    id: Number(r.id),
    deliveryDate: r.delivery_date,
    storeId: Number(r.store_id),
    orderId: Number(r.order_id),
    docNo: r.doc_no == null ? null : Number(r.doc_no),
    docYear: r.doc_year == null ? null : Number(r.doc_year),
    issuedAt: r.issued_at instanceof Date ? r.issued_at.toISOString() : String(r.issued_at),
    supplier: r.supplier,
    buyer: r.buyer,
    vatRate: Number(r.vat_rate),
    lines: (r.lines ?? []) as IssuedLine[],
    net: 0,
    vat: 0,
    gross: 0,
    editedAt: r.edited_at == null ? null : r.edited_at instanceof Date ? r.edited_at.toISOString() : String(r.edited_at),
    editedLogin: r.edited_login ?? null,
    editReason: r.edit_reason ?? null,
  }));
}

/** Магазины, у которых есть заказ на дату (для выписки всех документов даты). */
export async function storesWithOrders(deliveryDate: string): Promise<number[]> {
  const { rows } = await pool.query<{ store_id: number }>(
    'select distinct store_id from store_orders where delivery_date = $1::date order by store_id',
    [deliveryDate]
  );
  return rows.map((r) => Number(r.store_id));
}


/** Выписать документы за дату по всем магазинам с заказом. Возвращает число новых. */
export async function issueDateDocuments(
  deliveryDate: string,
  actor: Actor,
  overrides?: Record<number, { price: number; cost: number }>
): Promise<number> {
  const prod = await productionSettings();
  const supplier: IssuedSupplier = {
    name: prod.name,
    address: prod.siteAddress || prod.address,
    pib: prod.pib,
    mbr: prod.mb,
    account: prod.accounts[0] ?? '',
  };
  // К моменту выписки приём заказов закрыт: фиксируем номера в порядке печати.
  if (!config.pilot) await ensureDeliveryDocNumbers(deliveryDate);
  let created = 0;
  for (const storeId of await storesWithOrders(deliveryDate)) {
    const ok = await issueOrderDocument({ deliveryDate, storeId, supplier, vatRate: 20, actor, overrides });
    if (ok) created += 1;
  }
  return created;
}

export interface IssuedLineChange {
  packagingId: number;
  packQty?: number;
  price?: number;
  cost?: number;
}

/**
 * Правка уже выписанного документа — только явным действием, с причиной и журналом.
 * Возвращает количество изменённых строк.
 */
export async function updateIssuedDocument(input: {
  deliveryDate: string;
  storeId: number;
  changes: IssuedLineChange[];
  reason: string;
  actor: Actor;
}): Promise<number> {
  const reason = input.reason.trim();
  if (!reason) throw new ApiError(400, 'Укажите причину правки — она попадёт в журнал');
  if (!input.changes.length) throw new ApiError(400, 'Нет строк для правки');
  return tx(async (client) => {
    await lockDeliveryDate(client, input.deliveryDate);
    if (await isProduction(client,input.deliveryDate,input.storeId))
      throw new ApiError(409,'Документ закреплён за фактической отгрузкой');
    const { rows } = await client.query<{ id: number; lines: IssuedLine[]; vat_rate: number; doc_no: number | null; doc_year: number | null }>(
      `select id, lines, vat_rate::float8 as vat_rate, doc_no, doc_year
         from order_documents
        where delivery_date = $1::date and store_id = $2
        for update`,
      [input.deliveryDate, input.storeId]
    );
    if (!rows.length) throw new ApiError(404, 'Документ ещё не выписан — правьте заказ до фиксации');
    const doc = rows[0];
    const lines = doc.lines as IssuedLine[];
    const changes: { packagingId: number; name: string; before: Record<string, number>; after: Record<string, number> }[] = [];
    for (const ch of input.changes) {
      const line = lines.find((l) => l.packagingId === Number(ch.packagingId));
      if (!line) throw new ApiError(400, `Строка #${ch.packagingId} не найдена в документе`);
      const before = { packQty: line.packQty, price: line.price, cost: line.cost };
      if (ch.packQty != null) {
        if (!Number.isInteger(ch.packQty) || ch.packQty < 1 || ch.packQty > 999) {
          throw new ApiError(400, `«${line.name}»: количество упаковок — целое от 1 до 999`);
        }
        line.packQty = Number(ch.packQty);
      }
      if (ch.price != null) {
        if (!Number.isFinite(ch.price) || ch.price < 0) throw new ApiError(400, `«${line.name}»: цена не может быть отрицательной`);
        line.price = round2(Number(ch.price));
      }
      if (ch.cost != null) {
        if (!Number.isFinite(ch.cost) || ch.cost < 0) throw new ApiError(400, `«${line.name}»: себестоимость не может быть отрицательной`);
        line.cost = round2(Number(ch.cost));
      }
      const after = { packQty: line.packQty, price: line.price, cost: line.cost };
      if (before.packQty !== after.packQty || before.price !== after.price || before.cost !== after.cost) {
        changes.push({ packagingId: line.packagingId, name: line.name, before, after });
      }
    }
    if (!changes.length) throw new ApiError(400, 'Ничего не изменилось');
    const { reportQuantity } = await import('./order-report-units');
    let net = 0;
    let vat = 0;
    for (const l of lines) {
      const q = reportQuantity(l.packQty, l.qtyBase, l.priceBasis, l.dimension).qty;
      const lineNet = round2(q * l.price);
      net = round2(net + lineNet);
      vat = round2(vat + round2((lineNet * Number(doc.vat_rate)) / 100));
    }
    if (config.pilot) await client.query(
      `insert into pilot_document_revisions(document_id, before_document, reason, changed_by, changed_login)
       select d.id, to_jsonb(d), $2, $3, $4 from order_documents d where d.id=$1`,
      [doc.id, reason, input.actor?.id ?? null, input.actor?.login ?? 'system']);
    await client.query(
      `update order_documents
          set lines = $2::jsonb, net = $3, vat = $4, gross = $5,
              edited_at = now(), edited_by = $6, edited_login = $7, edit_reason = $8
        where id = $1`,
      [doc.id, JSON.stringify(lines), net, vat, round2(net + vat), input.actor?.id ?? null, input.actor?.login ?? 'system', reason]
    );
    await auditTx(client, input.actor, {
      action: 'update',
      entity: 'store_order',
      entityId: Number(doc.id),
      title: `Правка Otpremnica ${doc.doc_year ?? input.deliveryDate.slice(0, 4)}-${doc.doc_no ?? '?'} от ${input.deliveryDate}: ${changes.length} строк`,
      details: { reason, changes },
    });
    return changes.length;
  });
}
