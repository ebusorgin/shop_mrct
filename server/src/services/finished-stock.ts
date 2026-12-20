import type { PoolClient } from 'pg';
import { tx } from '../db';
import { ApiError } from '../http';
import { lotDate } from './lot-parts';
import { localDaySql, shiftDay } from './production';
import { batchMovements } from './finished-movements';
import { finishedExpirySettings } from './settings';

// Окно предупреждения по умолчанию. Фактическое значение берётся из настроек
// finished_expiry и совпадает с представлением pilot_finished_balances.
export const WARNING_DAYS = 3;

export type StockStatus = 'all' | 'expired' | 'soon' | 'ok' | 'quarantine';

export interface FinishedStockFilters {
  status: StockStatus;
  skuId?: number;
  storeId?: number;
  q?: string;
  expiresFrom?: string;
  expiresTo?: string;
  limit: number;
}

const STATUSES: StockStatus[] = ['all', 'expired', 'soon', 'ok', 'quarantine'];

const QUARANTINE_SQL =
  '(f.held or f.central_frozen > 0 or f.store_frozen > 0 or f.store_quarantined + f.store_unresolved > 0)';

// Все числовые поля приводятся к float8/int, чтобы pg отдавал JS-числа, а не строки numeric.
const ROW_COLUMNS = `
  f.batch_id::int as "batchId", f.name, f.unit, f.kind,
  f.sku_id::int as "skuId", f.sku_weight::float8 as "skuWeight",
  f.product_id::int as "productId", f.order_id::int as "orderId",
  f.origin_store_id::int as "originStoreId", f.origin_store as "originStore",
  f.produced_on::text as "producedOn", f.expires_on::text as "expiresOn",
  f.expiry_days::int as "expiryDays", f.expiry_status as "expiryStatus",
  f.qty::float8 as qty, f.remaining::float8 as remaining, f.reserved::float8 as reserved,
  f.held, f.central_available::float8 as "centralAvailable",
  f.central_frozen::float8 as "centralFrozen",
  f.central_written_off::float8 as "centralWrittenOff",
  f.central_adjusted::float8 as "centralAdjusted",
  f.transit::int as transit, f.store_on_hand::int as "storeOnHand",
  f.store_frozen::int as "storeFrozen", f.store_available::int as "storeAvailable",
  f.store_quarantined::int as "storeQuarantined", f.store_unresolved::int as "storeUnresolved",
  f.cost::float8 as cost, f.unit_cost::float8 as "unitCost"
`;

function queryText(value: unknown, label: string): string | undefined {
  if (value == null) return undefined;
  if (typeof value !== 'string') throw new ApiError(400, `Поле «${label}» должно быть строкой`);
  const trimmed = value.trim();
  return trimmed ? trimmed : undefined;
}

function queryId(value: unknown, label: string): number | undefined {
  if (value == null || value === '') return undefined;
  if (typeof value !== 'string' && typeof value !== 'number')
    throw new ApiError(400, `Поле «${label}» должно быть целым положительным числом`);
  const text = String(value).trim();
  if (!/^\d+$/.test(text)) throw new ApiError(400, `Поле «${label}» должно быть целым положительным числом`);
  const n = Number(text);
  if (!Number.isSafeInteger(n) || n <= 0 || n > 2147483647)
    throw new ApiError(400, `Поле «${label}» должно быть целым положительным числом`);
  return n;
}

function parseLimit(value: unknown, def: number): number {
  if (value == null || value === '') return def;
  if (typeof value !== 'string' && typeof value !== 'number')
    throw new ApiError(400, 'Лимит должен быть целым числом');
  const text = String(value).trim();
  if (!/^-?\d+$/.test(text)) throw new ApiError(400, 'Лимит должен быть целым числом');
  const n = Number(text);
  if (!Number.isSafeInteger(n)) throw new ApiError(400, 'Лимит должен быть целым числом');
  return Math.min(500, Math.max(1, n));
}

export function parseStockFilters(query: Record<string, unknown> = {}): FinishedStockFilters {
  const status = (queryText(query.status, 'status') ?? 'all') as StockStatus;
  if (!STATUSES.includes(status))
    throw new ApiError(400, 'Неизвестный статус партии: допустимы all, expired, soon, ok, quarantine');
  return {
    status,
    skuId: queryId(query.skuId, 'skuId'),
    storeId: queryId(query.storeId, 'storeId'),
    q: queryText(query.q, 'q'),
    expiresFrom: lotDate(query.expiresFrom),
    expiresTo: lotDate(query.expiresTo),
    limit: parseLimit(query.limit, 100),
  };
}

// Поиск по названию и точке идёт по шаблону; служебные символы LIKE экранируются.
function likePattern(term: string) {
  return '%' + term.replace(/[!_%]/g, ch => '!' + ch) + '%';
}

function buildWhere(filters: FinishedStockFilters) {
  const parts: string[] = [];
  const params: unknown[] = [];
  const add = (value: unknown) => {
    params.push(value);
    return '$' + params.length;
  };
  if (filters.status === 'expired' || filters.status === 'soon' || filters.status === 'ok')
    parts.push('f.expiry_status = ' + add(filters.status));
  else if (filters.status === 'quarantine')
    parts.push(QUARANTINE_SQL);
  if (filters.skuId != null) parts.push('f.sku_id = ' + add(filters.skuId) + '::int');
  if (filters.storeId != null)
    parts.push(`exists (select 1 from pilot_store_balances h
      where h.batch_id = f.batch_id and h.store_id = ${add(filters.storeId)}::int)`);
  if (filters.q) {
    const exact = add(filters.q);
    const pattern = add(likePattern(filters.q));
    parts.push(`(f.name ilike ${pattern} escape '!' or f.origin_store ilike ${pattern} escape '!'
      or f.batch_id::text = ${exact})`);
  }
  if (filters.expiresFrom) parts.push('f.expires_on >= ' + add(filters.expiresFrom) + '::date');
  if (filters.expiresTo) parts.push('f.expires_on <= ' + add(filters.expiresTo) + '::date');
  return { where: parts.length ? 'where ' + parts.join(' and ') : '', params };
}

async function localToday(c: PoolClient) {
  const { rows: [row] } = await c.query(`select ${localDaySql}::text as today`);
  return row.today as string;
}

export async function finishedStock(query: Record<string, unknown> = {}) {
  const filters = parseStockFilters(query);
  const { where, params } = buildWhere(filters);
  return tx(async c => {
    await c.query('set transaction isolation level repeatable read read only');
    const today = await localToday(c);
    const settings = await finishedExpirySettings(c);
    const { rows } = await c.query(
      `select ${ROW_COLUMNS} from pilot_finished_balances f ${where}
        order by f.expires_on, f.batch_id limit $${params.length + 1}`,
      [...params, filters.limit]);
    // Итоги считаются по всем строкам фильтра, а не только по попавшим в limit.
    const { rows: [totals] } = await c.query(`select count(*)::int as batches,
        count(*) filter (where f.expiry_status = 'expired')::int as expired,
        count(*) filter (where f.expiry_status = 'soon')::int as soon,
        count(*) filter (where ${QUARANTINE_SQL})::int as quarantine,
        coalesce(sum(f.central_available), 0)::float8 as "centralAvailable",
        coalesce(sum(f.reserved), 0)::float8 as reserved,
        coalesce(sum(f.transit), 0)::int as transit,
        coalesce(sum(f.store_on_hand), 0)::int as "storeOnHand",
        coalesce(sum(f.store_frozen), 0)::int as "storeFrozen",
        coalesce(sum(f.store_available), 0)::int as "storeAvailable"
      from pilot_finished_balances f ${where}`, params);
    return { today, warningDays: settings.warningDays, rows, totals };
  });
}

export async function finishedExpiry(limitInput: unknown = 200) {
  const limit = parseLimit(limitInput, 200);
  return tx(async c => {
    await c.query('set transaction isolation level repeatable read read only');
    const today = await localToday(c);
    const settings = await finishedExpirySettings(c);
    // Счётчики — по всем партиям, строки — только просроченные и истекающие.
    const { rows: [totals] } = await c.query(`select
        count(*) filter (where f.expiry_status = 'expired')::int as expired,
        count(*) filter (where f.expiry_status = 'soon')::int as soon,
        count(*) filter (where ${QUARANTINE_SQL})::int as quarantine
      from pilot_finished_balances f`);
    const { rows } = await c.query(
      `select ${ROW_COLUMNS} from pilot_finished_balances f
        where f.expiry_status in ('expired', 'soon')
        order by f.expires_on asc, f.batch_id asc limit $1`, [limit]);
    return { today, warningDays: settings.warningDays, totals, rows };
  });
}

export async function finishedStockCard(id: number, storeIdInput?: unknown) {
  if (!Number.isSafeInteger(id) || id <= 0 || id > 2147483647) throw new ApiError(404, 'Партия не найдена');
  const storeId = queryId(storeIdInput, 'storeId');
  return tx(async c => {
    await c.query('set transaction isolation level repeatable read read only');
    const { rows: [batch] } = await c.query(
      `select ${ROW_COLUMNS} from pilot_finished_balances f where f.batch_id = $1`, [id]);
    if (!batch) throw new ApiError(404, 'Партия не найдена');
    const { rows: locations } = await c.query(`select
        h.allocation_id::int as "allocationId", h.store_id::int as "storeId", s.name as store,
        d.delivery_date::text as "deliveryDate", concat(d.doc_year, '-', d.doc_no) as number,
        h.in_transit::int as "inTransit", h.accepted::int as accepted, h.on_hand::int as "onHand",
        h.frozen::int as frozen, h.available::int as available, h.written_off::int as "writtenOff",
        h.returned_center::int as "returnedCenter", h.adjusted::int as adjusted, h.blocked,
        h.shortage::int as shortage, h.unresolved::int as unresolved,
        h.quarantined::int as quarantined, h.returned::int as returned
      from pilot_store_balances h
      join pilot_allocations a on a.id = h.allocation_id
      join order_documents d on d.id = a.document_id
      join stores s on s.id = h.store_id
      where h.batch_id = $1 and ($2::int is null or h.store_id = $2)
      order by h.allocation_id`, [id, storeId ?? null]);
    const movements = await batchMovements(c, id, 50);
    return { batch, locations, movements };
  });
}

/**
 * Отчёт по срокам, движениям и потерям готовой продукции за период.
 * Даты периода включительно по местному дню Белграда (Europe/Belgrade).
 */
export async function finishedStockReport(query: Record<string, unknown> = {}) {
  const fromInput = lotDate(query.from);
  const toInput = lotDate(query.to);
  return tx(async c => {
    await c.query('set transaction isolation level repeatable read read only');
    const today = await localToday(c);
    const to = toInput ?? today;
    const from = fromInput ?? shiftDay(to, -30);
    if (from > to) throw new ApiError(400, 'Начало периода позже конца периода');
    const settings = await finishedExpirySettings(c);
    const period = `(m.created_at at time zone 'Europe/Belgrade')::date between $1::date and $2::date`;
    const { rows: [summary] } = await c.query(`select
        (select count(*) filter (where f.expiry_status = 'expired')::int
           from pilot_finished_balances f) as expired,
        (select count(*) filter (where f.expiry_status = 'soon')::int
           from pilot_finished_balances f) as soon,
        (select count(*) filter (where ${QUARANTINE_SQL})::int
           from pilot_finished_balances f) as quarantine,
        (select count(*)::int from pilot_batch_movements m
          where ${period} and m.kind <> 'consume_prep') as movements,
        (select count(*) filter (where m.kind in ('writeoff', 'shortage'))::int
           from pilot_batch_movements m where ${period}) as losses`,
      [from, to]);
    const { rows: expiring } = await c.query(
      `select ${ROW_COLUMNS} from pilot_finished_balances f
        where f.expiry_status in ('expired', 'soon')
        order by f.expires_on asc, f.batch_id asc`);
    const { rows: movementRows } = await c.query(
      `select m.batch_id::int as "batchId", b.facts->>'name' as name, b.facts->>'unit' as unit,
          case when b.sku_id is null then 'prep' else 'sku' end as kind,
          coalesce(sum(m.qty) filter (where m.kind = 'produce'), 0)::float8 as produced,
          coalesce(sum(m.qty) filter (where m.kind = 'reserve'), 0)::float8 as reserve,
          coalesce(sum(m.qty) filter (where m.kind = 'unreserve'), 0)::float8 as unreserve,
          coalesce(sum(m.qty) filter (where m.kind = 'ship'), 0)::float8 as ship,
          coalesce(sum(m.qty) filter (where m.kind = 'receive'), 0)::float8 as receive,
          coalesce(sum(m.qty) filter (where m.kind = 'return_center'), 0)::float8 as "returnCenter",
          coalesce(sum(m.qty) filter (where m.kind = 'hold'), 0)::float8 as hold,
          coalesce(sum(m.qty) filter (where m.kind = 'release'), 0)::float8 as release,
          coalesce(sum(m.qty) filter (where m.kind = 'writeoff'), 0)::float8 as writeoff,
          coalesce(sum(m.qty) filter (where m.kind = 'surplus'), 0)::float8 as surplus,
          coalesce(sum(m.qty) filter (where m.kind = 'shortage'), 0)::float8 as shortage
        from pilot_batch_movements m
        join pilot_batches b on b.id = m.batch_id
        where ${period} and m.kind <> 'consume_prep'
        group by m.batch_id, b.facts, b.sku_id
        order by m.batch_id asc`,
      [from, to]);
    const { rows: losses } = await c.query(
      `select m.batch_id::int as "batchId", b.facts->>'name' as name, b.facts->>'unit' as unit,
          m.kind,
          m.reason_code as "reasonCode", m.reason,
          sum(m.qty)::float8 as qty, count(*)::int as count
        from pilot_batch_movements m
        join pilot_batches b on b.id = m.batch_id
        where ${period} and m.kind in ('writeoff', 'shortage')
        group by m.batch_id, b.facts, b.sku_id, m.kind, m.reason_code, m.reason
        order by sum(m.qty) desc, m.batch_id asc`,
      [from, to]);
    return {
      from, to, today,
      warningDays: settings.warningDays,
      settings,
      summary,
      expiring,
      movements: movementRows,
      losses,
    };
  });
}
