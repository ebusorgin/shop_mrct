/**
 * Ручное списание склада по доставке магазинам.
 *
 * Заказы магазинов на дату состоят из фасовок (product_skus). Вес/количество фасовки — qty_base;
 * количество упаковок × qty_base даёт выпуск продукта. Рецептура (product_nodes, с полуфабрикатами
 * и потерями) раскрывается в чистое сырьё, и со склада списываются партии по FIFO: сначала самые
 * ранние приходы. Списание фиксируется в store_delivery_writeoffs; повторно на ту же дату/магазин
 * кнопка не сработает.
 */
import { accountingLines } from './accounting-lines';
import { config } from '../config';
import { lockDeliveryDate } from './accounting-guards';
import { PoolClient } from 'pg';
import { pool, tx } from '../db';
import { ApiError } from '../http';
import { ensureDeliveryDocNumbers } from './order-numbering';
import { fifoPreview, writeoffFifo } from './stock';
import { expandProductNeedTx } from './recipe-need';
import { auditTx, type Actor } from './audit';

const round2 = (n: number): number => Math.round((n + Number.EPSILON) * 100) / 100;
const round3 = (n: number): number => Math.round((n + Number.EPSILON) * 1000) / 1000;

export interface WriteoffLine {
  productId: number;
  name: string;
  unitCode: string;
  qty: number;
  /** Средняя цена списания по FIFO-партиям. */
  unitCost: number;
  cost: number;
  /** Текущий остаток на складе в базовых единицах (0 — нет строки/пусто). */
  stockQty: number;
  /** Хватает ли остатка на списание именно сейчас. */
  enough: boolean;
  /** Сколько партий будет затронуто. */
  lots: number;
  available: number;
  blocked: Record<string, number>;
  takes: Awaited<ReturnType<typeof fifoPreview>>['takes'];
  uncovered?: number;
}

export interface WriteoffOrder {
  id: number;
  storeId: number;
  storeCode: string;
  storeName: string;
  number: string;
  positions: number;
}

export interface WriteoffRecord {
  id: number;
  storeId: number | null;
  storeCode: string | null;
  storeName: string | null;
  at: string;
  login: string | null;
  costTotal: number;
  positions: number;
}

export interface WriteoffPreview {
  version?: string;
  date: string;
  storeId: number | null;
  orders: WriteoffOrder[];
  lines: WriteoffLine[];
  totalCost: number;
  /** Все списания на эту дату (для подсказки в интерфейсе). */
  records: WriteoffRecord[];
  /** Текущее списание уже перекрывает запрошенный охват — повторно нельзя. */
  blocked: boolean;
  /** Позиций, которых не хватает на складе (списание невозможно). */
  shortages: number;
  /** Можно ли проводить списание прямо сейчас. */
  canPost: boolean;
}

export interface WriteoffResult {
  id: number;
  date: string;
  storeId: number | null;
  positions: number;
  totalCost: number;
  orders: number;
  /** Сколько строк журнала создано (одна на каждую забранную партию). */
  movements: number;
}

import { fingerprint, recipeSnapshot } from './order-version';

interface OrderRow {
  skuId:number;
  price:number;
  orderId: number;
  storeId: number;
  storeCode: string;
  storeName: string;
  docNo: string | null;
  qty: number;
  qtyBase: number;
  productId: number;
  cardName: string;
}

function dateParam(date: string): string {
  const parsed = new Date(`${date}T00:00:00Z`);
  if (!/^\d{4}-\d{2}-\d{2}$/.test(date) || Number.isNaN(parsed.getTime()) || parsed.toISOString().slice(0, 10) !== date) {
    throw new ApiError(400, 'date: требуется дата в формате YYYY-MM-DD');
  }
  return date;
}

function storeParam(storeId: number | null | undefined): number | null {
  if (storeId == null) return null;
  if (!Number.isInteger(storeId) || storeId <= 0) throw new ApiError(400, 'storeId: требуется целое положительное число');
  return storeId;
}

/** Момент списания — вечер дня доставки: так движения ложатся в историю, а не на «сегодня». */
function writeoffAt(date: string): Date | string {
  if (config.pilot) return date + ' 18:00:00 Europe/Belgrade';
  return new Date(`${date}T18:00:00`);
}

async function loadRecords(client: PoolClient, date: string): Promise<WriteoffRecord[]> {
  const { rows } = await client.query(
    `select w.id::int as id, w.store_id as "storeId", s.code as "storeCode", s.name as "storeName",
            w.created_at as at, w.created_login as login,
            w.cost_total::float8 as "costTotal", w.positions
       from store_delivery_writeoffs w
       left join stores s on s.id = w.store_id
      where w.delivery_date = $1::date
      order by w.store_id nulls first, w.created_at`,
    [date]
  );
  return rows as WriteoffRecord[];
}

function isBlocked(records: WriteoffRecord[], storeId: number | null): boolean {
  return records.some((r) => storeId == null || r.storeId == null || r.storeId === storeId);
}

async function loadOrderRows(client: PoolClient, date: string, storeId: number | null): Promise<OrderRow[]> {
  const { rows } = await client.query<OrderRow>(
    `select o.id as "orderId", o.store_id as "storeId", s.code as "storeCode", s.name as "storeName",
            o.doc_no::text as "docNo",
            i.packaging_id as "skuId",i.price,i.qty, i.qty_base as "qtyBase",
            i.product_id as "productId", coalesce(i.pack_name,i.name) as "cardName"
       from store_orders o
       join stores s on s.id = o.store_id
       join ${accountingLines()}
      where o.delivery_date = $1::date
        ${config.pilot ? 'and not exists(select 1 from pilot_order_versions pv where pv.order_id=o.id and pv.confirmed)' : ''}
        and ($2::int is null or o.store_id = $2)
      order by s.code, o.id, i.pack_name, i.packaging_id`,
    [date, storeId]
  );
  return rows;
}

/**
 * Раскрывает все заказы даты в потребность чистого сырья.
 * Возвращает заказы (для подписи) и потребность materialId -> количество в базовых единицах.
 */
async function buildNeeds(
  client: PoolClient,
  date: string,
  storeId: number | null
): Promise<{ orders: WriteoffOrder[]; need: Map<number, number> }> {
  const rows = await loadOrderRows(client, date, storeId);
  if (!rows.length) {
    if (config.pilot) {
      const production = await client.query(`
        select 1 from store_orders o join pilot_order_versions v on v.order_id=o.id and v.confirmed
        where o.delivery_date=$1 and ($2::int is null or o.store_id=$2) limit 1`, [date, storeId]);
      if (production.rowCount) {
        throw new ApiError(409,
          'Заказы переданы в производство. Сырьё списывается при выпуске. Откройте «Выпуск и отгрузка».',
          { production: true });
      }
    }
    throw new ApiError(
      404,
      storeId == null ? 'На эту дату нет заказов магазинов' : 'У этого магазина нет заказа на эту дату'
    );
  }

  const byProduct = new Map<number, { name: string; out: number }>();
  const orders = new Map<number, WriteoffOrder>();
  for (const r of rows) {
    const out = r.qty * r.qtyBase;
    if (!(out > 0)) {
      throw new ApiError(400, `Не удалось посчитать количество для «${r.cardName}»: проверьте вес фасовки`);
    }
    const item = byProduct.get(r.productId) ?? { name: r.cardName, out: 0 };
    item.out += out;
    byProduct.set(r.productId, item);

    let order = orders.get(r.orderId);
    if (!order) {
      order = {
        id: r.orderId,
        storeId: r.storeId,
        storeCode: r.storeCode,
        storeName: r.storeName,
        number: `${date.slice(0, 4)}-${r.docNo ?? r.orderId}`,
        positions: 0,
      };
      orders.set(r.orderId, order);
    }
    order.positions++;
  }

  const need = new Map<number, number>();
  for (const [productId, info] of byProduct) {
    let raw: { materialId: number; qty: number }[];
    try {
      raw = await expandProductNeedTx(client, productId, round3(info.out));
    } catch (e) {
      const msg = e instanceof Error ? e.message : String(e);
      throw new ApiError(400, `Не удалось раскрыть рецепт «${info.name}»: ${msg}`);
    }
    for (const n of raw) need.set(n.materialId, (need.get(n.materialId) ?? 0) + n.qty);
  }

  return { orders: [...orders.values()], need };
}

async function productLines(client: PoolClient, need: Map<number, number>, date: string): Promise<WriteoffLine[]> {
  const ids = [...need.keys()].sort((a, b) => a - b);
  if (!ids.length) return [];
  const { rows } = await client.query(
    `select m.id, m.name, u.code as "unitCode"
       from materials m join units u on u.id = m.unit_id
      where m.id = any($1::int[])`,
    [ids]
  );
  const byId = new Map<number, { name: string; unitCode: string }>(
    rows.map((r: { id: number; name: string; unitCode: string }) => [Number(r.id), { name: r.name, unitCode: r.unitCode }])
  );
  const lines: WriteoffLine[] = [];
  for (const [productId, qty] of need) {
    const info = byId.get(productId);
    if (!info) throw new ApiError(400, `Сырьё #${productId} из техкарты не найдено в номенклатуре`);
    const q = round3(qty);
    const fifo = await fifoPreview(client, productId, q, writeoffAt(date));
    const cost = round2(fifo.cost);
    lines.push({
      productId,
      name: info.name,
      unitCode: info.unitCode,
      qty: q,
      unitCost: q > 0 ? round2(fifo.cost / q) : 0,
      cost,
      stockQty: round3(fifo.stockQty),
      enough: fifo.enough,
      available: fifo.available,
      blocked: fifo.blocked,
      takes: fifo.takes,
      lots: fifo.takes.filter(t => t.lotId != null).length,
      uncovered: fifo.uncovered,
    });
  }
  lines.sort((a, b) => a.name.localeCompare(b.name, 'ru'));
  return lines;
}

async function writeoffVersion(c:PoolClient,date:string,storeId:number|null,lines:WriteoffLine[]) {
  const rows = await loadOrderRows(c,date,storeId);
  const recipes = [];
  for (const row of new Map(rows.map(r=>[r.skuId,r])).values()) {
    recipes.push(await recipeSnapshot(c,row.productId,row.skuId));
  }
  const {rows:stock} = await c.query(`select s.product_id,s.qty,s.avg_cost,m.shelf_life_days,
    (select max(id) from movements where product_id=s.product_id) journal,
    (select jsonb_agg(l order by l.id) from stock_lots l where l.product_id=s.product_id and l.qty_left>0) lots
    from stock s join materials m on m.id=s.product_id where s.product_id=any($1) order by s.product_id`,
    [lines.map(l=>l.productId)]);
  return fingerprint({rows,recipes,stock,lines});
}

/** Предпросмотр: что именно уйдёт со склада, из каких партий и во сколько это оценивается. */
export async function deliveryWriteoffPreview(
  rawDate: string,
  rawStoreId: number | null | undefined
): Promise<WriteoffPreview> {
  const date = dateParam(rawDate);
  const storeId = storeParam(rawStoreId);
  if (!config.pilot) await ensureDeliveryDocNumbers(date);
  return tx(async client=>{
    await client.query('set transaction isolation level repeatable read read only');
    const records = await loadRecords(client, date);
    const { orders, need } = await buildNeeds(client, date, storeId);
    const lines = await productLines(client, need, date);
    const totalCost = round2(lines.reduce((s, l) => s + l.cost, 0));
    const shortages = lines.filter((l) => !l.enough).length;
    const blocked = isBlocked(records, storeId);
    const version = config.pilot ? await writeoffVersion(client,date,storeId,lines) : undefined;
    return { date, storeId, orders, lines, totalCost, records, blocked, shortages, version, canPost: !blocked && lines.length > 0 && shortages === 0 };
  });
}

/** Статус списаний на дату — для бейджа в архиве, без расчёта рецептов. */
export async function deliveryWriteoffStatus(rawDate: string): Promise<{ date: string; records: WriteoffRecord[] }> {
  const date = dateParam(rawDate);
  const client = await pool.connect();
  try {
    return { date, records: await loadRecords(client, date) };
  } finally {
    client.release();
  }
}

/**
 * Списание: фиксируем запись, забираем партии по FIFO и пишем движения writeoff.
 * Повтор на ту же дату/магазин невозможен; недостаток остатка откатывает всё.
 */
export async function postDeliveryWriteoff(
  rawDate: string,
  rawStoreId: number | null | undefined,
  actor: Actor,
  note = '',
  runTx: typeof tx = tx,
  commandKey?: string,
  expectedVersion?: string
): Promise<WriteoffResult> {
  const date = dateParam(rawDate);
  const storeId = storeParam(rawStoreId);
  const at = writeoffAt(date);
  if (!config.pilot) await ensureDeliveryDocNumbers(date);
  const key = config.pilot ? commandKey : undefined;
  if (key !== undefined && !/^[a-zA-Z0-9_.:-]{8,128}$/.test(key)) {
    throw new ApiError(400, 'Некорректный ключ операции');
  }

  return runTx(async (client) => {
    const request = { date, storeId, note, expectedVersion, actor: actor?.id ?? null };
    if (key) {
      await client.query('select pg_advisory_xact_lock(71002, hashtext($1))', [key]);
      const { rows: [previous] } = await client.query(
        'select request=$2::jsonb as same, result from pilot_writeoff_commands where command_key=$1',
        [key, request]);
      if (previous) {
        if (!previous.same) throw new ApiError(409, 'Ключ операции уже использован с другими параметрами');
        return previous.result as WriteoffResult;
      }
    }
    await lockDeliveryDate(client, date);
    if (config.pilot) await client.query('select pg_advisory_xact_lock(71004,1)');
    // конкурентные нажатия: блокируем существующие записи даты
    await client.query('select 1 from store_delivery_writeoffs where delivery_date = $1::date for update', [date]);
    const records = await loadRecords(client, date);
    if (isBlocked(records, storeId)) {
      throw new ApiError(409, 'На эту дату списание уже сделано — повторно списывать нельзя');
    }

    const { orders, need } = await buildNeeds(client, date, storeId);
    const productIds = [...need.keys()].sort((a, b) => a - b);
    await client.query('select 1 from stock where product_id = any($1::int[]) order by product_id for update', [productIds]);
    if (config.pilot) {
      await client.query('select id from stock_lots where product_id=any($1) order by id for update',[productIds]);
    }
    const lines = await productLines(client, need, date);
    if (config.pilot && expectedVersion!==undefined && expectedVersion!==await writeoffVersion(client,date,storeId,lines))
      throw new ApiError(409,'Изменился заказ, состав или остатки. Повторите расчёт',{current:lines});
    if (!lines.length) throw new ApiError(400, 'В заказах нет позиций для списания');
    const mismatch = lines.find(l => l.uncovered);
    if (mismatch) throw new ApiError(409,
      `«${mismatch.name}» — расхождение с партиями ${mismatch.uncovered} ${mismatch.unitCode}. Откройте сверку склада`);
    const shorts = lines.filter((l) => !l.enough);
    if (shorts.length) {
      const detail = shorts
        .slice(0, 5)
        .map((l) => `${l.name}: нужно ${l.qty} ${l.unitCode}, доступно ${l.available} ${l.unitCode}`)
        .join('; ');
      throw new ApiError(
        409,
        `На складе не хватает сырья для ${shorts.length} ${shorts.length === 1 ? 'позиции' : 'позиций'}: ${detail}${shorts.length > 5 ? ' …' : ''}. Проверьте сроки, резервы и партии.`
      );
    }

    const { rows: head } = await client.query(
      `insert into store_delivery_writeoffs (delivery_date, store_id, note, created_by, created_login, positions, created_at)
       values ($1::date, $2, $3, $4, $5, $6, $7) returning id`,
      [date, storeId, note, actor?.id ?? null, actor?.login ?? 'system', lines.length, at]
    );
    const writeoffId = Number(head[0].id);

    let totalCost = 0;
    let movements = 0;
    for (const line of lines) {
      const res = await writeoffFifo(client, {
        productId: line.productId,
        qty: line.qty,
        docType: 'store_delivery',
        docId: writeoffId,
        comment: `Доставка ${date}${storeId == null ? ' · все магазины' : ` · магазин #${storeId}`}`,
        actor,
        at,
      });
      totalCost += res.cost;
      movements += res.takes.length;
    }
    totalCost = round2(totalCost);
    await client.query('update store_delivery_writeoffs set cost_total = $2 where id = $1', [writeoffId, totalCost]);

    const stores = new Set(orders.map((o) => o.storeId));
    await auditTx(client, actor, {
      action: 'post',
      entity: 'store_order',
      entityId: writeoffId,
      title: `Списание склада по доставке ${date}${storeId == null ? ' · все магазины' : ` · магазин #${storeId}`}`,
      details: { date, storeId, writeoffId, orders: orders.length, stores: stores.size, positions: lines.length, totalCost },
    });

    const result = { id: writeoffId, date, storeId, positions: lines.length, totalCost, orders: orders.length, movements };
    if (key) await client.query(
      'insert into pilot_writeoff_commands(command_key, request, writeoff_id, result) values ($1,$2,$3,$4)',
      [key, request, writeoffId, result]);
    return result;
  });
}
