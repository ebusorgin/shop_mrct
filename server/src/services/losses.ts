import { createHash } from 'crypto';
import type { PoolClient } from 'pg';
import { pool, tx } from '../db';
import { ApiError, reqInt, reqStr } from '../http';
import type { AuthUser } from './auth';
import { auditTx } from './audit';
import { traceSeries } from './dispatch';
import { recordMovement } from './finished-movements';

export type Input = Record<string, unknown>;

const HOLD_CODES = ['spoilage', 'expiry', 'breakage', 'recall', 'other'];
const RELEASE_CODES = ['checked_ok', 'mistake', 'other'];
const WRITE_CODES = ['spoilage', 'expiry', 'breakage', 'recall', 'other'];

interface StockState {
  allocation_id: number; state: string; batch_id: number; version_id: number; order_id: number;
  store_id: number; date: string; sku_id: number | null; held: boolean; expires_on: string;
  has_receipt: boolean; accepted: number; holds: number; releases: number; written: number;
  returned_center: number; surplus: number; shortage: number;
}

interface SnapshotLine {
  allocationId: number; batchId: number; skuId: number | null; name: string; expiresOn: string;
  expected: number; frozen: number;
}

interface CountRow {
  id: number; store_id: number; status: string; command_key: string; started_by: number;
  started_at: string; version: string; snapshot: SnapshotLine[]; submit_key: string | null;
  counted: { allocationId: number; counted: number }[] | null; submitted_by: number | null;
  submitted_at: string | null; decision_key: string | null; decision_reason: string | null;
  approved_by: number | null; approved_at: string | null; result: unknown;
}

function commandKey(input: Input) {
  const key = reqStr(input, 'key');
  if (!/^[a-zA-Z0-9_.:-]{8,128}$/.test(key)) throw new ApiError(400, 'Неверный ключ операции');
  return key;
}

function reasonText(input: Input) {
  const reason = reqStr(input, 'reason');
  const length = [...reason].length;
  if (length < 3 || length > 500) throw new ApiError(400, 'Укажите основание от 3 до 500 символов');
  return reason;
}

function reasonCode(input: Input, allowed: string[]) {
  const code = reqStr(input, 'reasonCode');
  if (!allowed.includes(code)) throw new ApiError(400, 'Неизвестное основание операции');
  return code;
}

function packages(value: unknown) {
  const n = Number(value);
  if (!Number.isSafeInteger(n) || n <= 0 || n > 999999)
    throw new ApiError(400, 'Укажите целое положительное количество упаковок');
  return n;
}

export function lossCommand(
  input: Input, actor: AuthUser, op: string, run: (c: PoolClient) => Promise<object>,
) {
  const key = commandKey(input);
  const request = { input, op, actor: actor.id };
  return tx(async c => {
    await c.query('select pg_advisory_xact_lock(71008,hashtext($1))', [key]);
    const { rows: [old] } = await c.query(
      'select request=$2::jsonb same,result from pilot_loss_commands where command_key=$1', [key, request]);
    if (old) {
      if (!old.same) throw new ApiError(409, 'Ключ использован для другой операции');
      return old.result as object;
    }
    const result = await run(c);
    await c.query('insert into pilot_loss_commands(command_key,request,result) values($1,$2,$3)',
      [key, request, result]);
    return result;
  });
}

async function loadStock(c: PoolClient, id: number) {
  await c.query('select id from pilot_allocations where id=$1 for update', [id]);
  const { rows: [row] } = await c.query<StockState>(`
    select a.id allocation_id,a.state,a.batch_id,a.version_id,d.order_id,d.store_id,d.delivery_date::text date,
      b.sku_id,b.held,b.expires_on::text expires_on,r.allocation_id is not null has_receipt,
      coalesce(r.accepted,0)::int accepted,
      coalesce(e.holds,0)::int holds,coalesce(e.releases,0)::int releases,coalesce(e.written,0)::int written,
      coalesce(e.returned_center,0)::int returned_center,coalesce(e.surplus,0)::int surplus,
      coalesce(e.shortage,0)::int shortage
    from pilot_allocations a join order_documents d on d.id=a.document_id
    join pilot_batches b on b.id=a.batch_id
    left join pilot_store_receipts r on r.allocation_id=a.id
    left join (
      select allocation_id,
        sum(qty) filter (where kind='hold') holds,
        sum(qty) filter (where kind='release') releases,
        sum(qty) filter (where kind='writeoff') written,
        sum(qty) filter (where kind='return_center') returned_center,
        sum(qty) filter (where kind='surplus') surplus,
        sum(qty) filter (where kind='shortage') shortage
      from pilot_store_events group by allocation_id
    ) e on e.allocation_id=a.id
    where a.id=$1`, [id]);
  return row;
}

function balance(s: StockState) {
  const onHand = s.accepted + s.surplus - s.shortage - s.written - s.returned_center;
  const frozen = s.holds - s.releases - s.written - s.returned_center;
  return { onHand, frozen, available: onHand - frozen };
}

function stockError(actor: AuthUser, s: StockState | undefined) {
  if (!s || s.state !== 'transit') throw new ApiError(404, 'Поставка не найдена');
  if (actor.storeId != null && s.store_id !== actor.storeId) throw new ApiError(404, 'Поставка не найдена');
  if (!s.has_receipt || s.accepted <= 0) throw new ApiError(409, 'В магазине нет принятого остатка');
}

function titleOf(kind: string) {
  return kind === 'hold' ? 'Карантин'
    : kind === 'release' ? 'Снятие с карантина'
    : kind === 'writeoff' ? 'Списание потерь' : 'Возврат в центр';
}

async function eventOp(input: Input, actor: AuthUser, kind: 'hold' | 'release' | 'writeoff' | 'return_center') {
  const id = reqInt(input, 'allocationId');
  const qty = packages(input.qty);
  const codes = kind === 'hold' ? HOLD_CODES : kind === 'release' ? RELEASE_CODES : WRITE_CODES;
  const reasonCodeValue = reasonCode(input, codes);
  const reason = reasonText(input);
  return lossCommand(input, actor, kind, async c => {
    const s = await loadStock(c, id);
    stockError(actor, s);
    const before = balance(s!);
    if (kind === 'hold') {
      if (qty > before.available) throw new ApiError(409, 'Недостаточно доступного остатка для карантина');
    } else if (qty > before.frozen) {
      throw new ApiError(409, 'В карантине недостаточно количества');
    }
    const key = commandKey(input);
    const { rows: [ev] } = await c.query(`insert into pilot_store_events
      (allocation_id,batch_id,kind,qty,reason_code,reason,command_key,actor_id)
      values($1,$2,$3,$4,$5,$6,$7,$8) returning id`,
      [id, s!.batch_id, kind, qty, reasonCodeValue, reason, key, actor.id]);
    const eventId = Number(ev.id);
    await recordMovement(c, { batchId: s!.batch_id, kind, qty, location: 'store',
      storeId: s!.store_id, allocationId: id, commandKey: key, actorId: actor.id,
      reasonCode: reasonCodeValue, reason, details: { eventId } });
    const after = kind === 'hold'
      ? { onHand: before.onHand, frozen: before.frozen + qty, available: before.available - qty }
      : kind === 'release'
        ? { onHand: before.onHand, frozen: before.frozen - qty, available: before.available + qty }
        : { onHand: before.onHand - qty, frozen: before.frozen - qty, available: before.available };
    const result = { id: eventId, allocationId: id, kind, qty, reasonCode: reasonCodeValue, reason, ...after };
    await auditTx(c, actor, {
      action: kind === 'hold' ? 'post' : kind === 'release' ? 'adjust' : 'adjust',
      entity: 'store', entityId: s!.store_id,
      title: titleOf(kind) + ' · магазин ' + s!.store_id + ' · партия ' + s!.batch_id,
      details: { allocationId: id, qty, reasonCode: reasonCodeValue, reason, ...after },
    });
    return result;
  });
}

export const holdStock = (input: Input, actor: AuthUser) => eventOp(input, actor, 'hold');
export const releaseStock = (input: Input, actor: AuthUser) => eventOp(input, actor, 'release');
export const writeoffStock = (input: Input, actor: AuthUser) => eventOp(input, actor, 'writeoff');
export const returnStock = (input: Input, actor: AuthUser) => eventOp(input, actor, 'return_center');

// Отзыв меняет общий признак held у партии: пишем это в журнал движений по
// затронутой центральной и магазинной части, чтобы история была непрерывной.
async function recordRecallMovements(
  c: PoolClient, actor: AuthUser, batchIds: number[], kind: 'hold' | 'release',
  reason: string, key: string, details: Record<string, unknown>,
) {
  if (!batchIds.length) return;
  const central = await c.query(
    'select id::int id, remaining::float8 remaining from pilot_batches where id=any($1) order by id',
    [batchIds]);
  for (const b of central.rows) {
    const qty = Number(b.remaining);
    if (qty <= 0) continue;
    await recordMovement(c, {
      batchId: Number(b.id), kind, qty, location: 'central', reasonCode: 'recall', reason,
      commandKey: key, actorId: actor.id, details: { ...details, part: 'central' },
    });
  }
  const stores = await c.query(`select h.batch_id::int "batchId", h.store_id::int "storeId",
      h.allocation_id::int "allocationId", (h.on_hand + h.in_transit)::float8 qty
    from pilot_store_balances h
    where h.batch_id=any($1) and h.on_hand + h.in_transit > 0
    order by h.allocation_id`, [batchIds]);
  for (const row of stores.rows) {
    await recordMovement(c, {
      batchId: Number(row.batchId), kind, qty: Number(row.qty), location: 'store',
      storeId: Number(row.storeId), allocationId: Number(row.allocationId),
      reasonCode: 'recall', reason, commandKey: key, actorId: actor.id,
      details: { ...details, part: 'store' },
    });
  }
}

export function recallSeries(input: Input, actor: AuthUser) {
  const lotId = reqInt(input, 'seriesLotId');
  const reason = reasonText(input);
  return lossCommand(input, actor, 'recall', async c => {
    const series = await traceSeries(c, lotId) as {
      lots: { id: number | string }[]; batches: { id: number | string }[];
    };
    const lotIds = series.lots.map(l => Number(l.id)).sort((a, b) => a - b);
    const batchIds = series.batches.map(b => Number(b.id)).sort((a, b) => a - b);
    if (batchIds.length) await c.query('select id from pilot_batches where id=any($1) order by id for update', [batchIds]);
    if (lotIds.length) await c.query('select id from stock_lots where id=any($1) order by id for update', [lotIds]);
    const heldBatches = batchIds.length ? (await c.query(
      'update pilot_batches set held=true where id=any($1) and not held returning id', [batchIds])).rows.map(r => Number(r.id)) : [];
    const heldLots = lotIds.length ? (await c.query(
      'update stock_lots set held=true where id=any($1) and not held returning id', [lotIds])).rows.map(r => Number(r.id)) : [];
    const { rows: [recall] } = await c.query(`insert into pilot_recalls
      (command_key,source_lot_id,lot_ids,batch_ids,reason,actor_id)
      values($1,$2,$3,$4,$5,$6) returning id`,
      [commandKey(input), lotId, JSON.stringify(lotIds), JSON.stringify(batchIds), reason, actor.id]);
    const result = { id: Number(recall.id), sourceLotId: lotId, lotIds, batchIds, newlyHeldLots: heldLots, newlyHeldBatches: heldBatches };
    await recordRecallMovements(c, actor, heldBatches, 'hold', reason, commandKey(input),
      { recallId: result.id, sourceLotId: lotId, lotIds });
    await auditTx(c, actor, {
      action: 'adjust', entity: 'stock', entityId: lotId,
      title: 'Отзыв серии · партия сырья №' + lotId,
      details: { ...result, reason },
    });
    return result;
  });
}

export function releaseRecall(input: Input, actor: AuthUser) {
  const id = reqInt(input, 'id');
  const reason = reasonText(input);
  return lossCommand(input, actor, 'recall-release', async c => {
    const { rows: [r] } = await c.query(
      'select * from pilot_recalls where id=$1 for update', [id]);
    if (!r) throw new ApiError(404, 'Отзыв не найден');
    if (r.released_at) throw new ApiError(409, 'Отзыв уже снят');
    const active = (await c.query(
      'select batch_ids,lot_ids from pilot_recalls where id<>$1 and released_at is null', [id])).rows;
    const stillBatches = new Set(active.flatMap(x => (x.batch_ids as number[]).map(Number)));
    const stillLots = new Set(active.flatMap(x => (x.lot_ids as number[]).map(Number)));
    const batches = (r.batch_ids as number[]).map(Number).filter(x => !stillBatches.has(x)).sort((a, b) => a - b);
    const lots = (r.lot_ids as number[]).map(Number).filter(x => !stillLots.has(x)).sort((a, b) => a - b);
    if (batches.length) await c.query('update pilot_batches set held=false where id=any($1)', [batches]);
    if (lots.length) await c.query('update stock_lots set held=false where id=any($1)', [lots]);
    await c.query(`update pilot_recalls set release_key=$2,release_reason=$3,released_by=$4,
      released_at=clock_timestamp() where id=$1`, [id, commandKey(input), reason, actor.id]);
    const result = { id, released: true, batches, lots, reason };
    await recordRecallMovements(c, actor, batches, 'release', reason, commandKey(input),
      { recallId: id, sourceLotId: Number(r.source_lot_id) });
    await auditTx(c, actor, {
      action: 'adjust', entity: 'stock', entityId: r.source_lot_id,
      title: 'Снятие отзыва · №' + id, details: result,
    });
    return result;
  });
}

async function storeStock(c: PoolClient, storeId: number) {
  await c.query(`select a.id from pilot_allocations a join order_documents d on d.id=a.document_id
    where d.store_id=$1 and a.state='transit' order by a.id for update of a`, [storeId]);
  const { rows } = await c.query(`
    select h.allocation_id::int as "allocationId", h.batch_id::int as "batchId",
      h.sku_id::int as "skuId", concat_ws(' · ',line->>'name',line->>'packName') as name,
      b.expires_on::text as "expiresOn", h.accepted::int accepted, h.on_hand::int expected,
      h.frozen::int frozen, h.written_off::int "writtenOff", h.returned_center::int "returnedCenter",
      h.adjusted::int adjusted, h.blocked, h.quarantined::int quarantined, h.unresolved::int unresolved,
      h.shortage::int shortage, h.returned::int returned,
      (clock_timestamp() at time zone 'Europe/Belgrade')::date::text as today
    from pilot_store_balances h join pilot_batches b on b.id=h.batch_id
    join pilot_allocations a on a.id=h.allocation_id join pilot_order_versions v on v.id=a.version_id
    join lateral jsonb_array_elements(v.lines) line on (line->>'packagingId')::int=h.sku_id
    where h.store_id=$1 order by h.allocation_id`, [storeId]);
  const version = createHash('sha256').update(JSON.stringify(rows)).digest('hex');
  const lines: SnapshotLine[] = rows
    .filter(r => Number(r.expected) > 0)
    .map(r => ({
      allocationId: Number(r.allocationId), batchId: Number(r.batchId),
      skuId: r.skuId == null ? null : Number(r.skuId), name: r.name, expiresOn: r.expiresOn,
      expected: Number(r.expected), frozen: Number(r.frozen),
    }));
  return { version, lines };
}

function blindLine(line: SnapshotLine) {
  return { allocationId: line.allocationId, batchId: line.batchId, skuId: line.skuId,
    name: line.name, expiresOn: line.expiresOn };
}

export function startCount(input: Input, actor: AuthUser) {
  if (actor.storeId == null) throw new ApiError(403, 'Доступно только сотруднику магазина');
  return lossCommand(input, actor, 'count-start', async c => {
    const storeId = actor.storeId!;
    const { version, lines } = await storeStock(c, storeId);
    if (!lines.length) throw new ApiError(409, 'В магазине нет остатков для пересчёта');
    await c.query(`update pilot_store_counts set status='cancelled'
      where store_id=$1 and status='counting'`, [storeId]);
    const { rows: [cnt] } = await c.query(`insert into pilot_store_counts
      (store_id,command_key,started_by,version,snapshot) values($1,$2,$3,$4,$5)
      returning id,started_at`, [storeId, commandKey(input), actor.id, version, JSON.stringify(lines)]);
    await auditTx(c, actor, {
      action: 'post', entity: 'store', entityId: storeId,
      title: 'Слепой пересчёт · начало', details: { id: Number(cnt.id), positions: lines.length },
    });
    return { id: Number(cnt.id), status: 'counting', startedAt: cnt.started_at, items: lines.map(blindLine) };
  });
}

function countedItems(input: Input, snapshot: SnapshotLine[]) {
  if (!Array.isArray(input.items)) throw new ApiError(400, 'Передайте пересчитанные позиции');
  const map = new Map<number, number>();
  for (const raw of input.items as Record<string, unknown>[]) {
    const allocationId = reqInt(raw, 'allocationId');
    const counted = Number(raw.counted);
    if (!Number.isSafeInteger(counted) || counted < 0 || counted > 999999)
      throw new ApiError(400, 'Укажите целое количество упаковок от 0 до 999999');
    if (map.has(allocationId)) throw new ApiError(400, 'Повторная позиция пересчёта');
    map.set(allocationId, counted);
  }
  if (map.size !== snapshot.length || snapshot.some(l => !map.has(l.allocationId)))
    throw new ApiError(400, 'Пересчитайте все позиции из списка');
  return snapshot.map(l => ({ allocationId: l.allocationId, counted: map.get(l.allocationId)! }));
}

export function submitCount(input: Input, actor: AuthUser) {
  if (actor.storeId == null) throw new ApiError(403, 'Доступно только сотруднику магазина');
  const id = reqInt(input, 'id');
  return lossCommand(input, actor, 'count-submit', async c => {
    const { rows: [cnt] } = await c.query<CountRow>(
      'select * from pilot_store_counts where id=$1 and store_id=$2 for update', [id, actor.storeId]);
    if (!cnt || cnt.status === 'cancelled') throw new ApiError(404, 'Пересчёт не найден');
    if (cnt.status === 'approved') throw new ApiError(409, 'Пересчёт уже подтверждён');
    if (cnt.status === 'submitted') throw new ApiError(409, 'Пересчёт уже отправлен');
    const snapshot = cnt.snapshot;
    const counted = countedItems(input, snapshot);
    const { version } = await storeStock(c, actor.storeId!);
    if (version !== cnt.version)
      throw new ApiError(409, 'Остатки изменились после начала пересчёта. Начните новый пересчёт');
    await c.query(`update pilot_store_counts set status='submitted',submit_key=$2,counted=$3,
      submitted_by=$4,submitted_at=clock_timestamp() where id=$1`,
      [id, commandKey(input), JSON.stringify(counted), actor.id]);
    await auditTx(c, actor, {
      action: 'post', entity: 'store', entityId: actor.storeId,
      title: 'Слепой пересчёт · отправлен', details: { id, positions: counted.length },
    });
    return { id, status: 'submitted' };
  });
}

export function approveCount(input: Input, actor: AuthUser) {
  const id = reqInt(input, 'id');
  const reason = reasonText(input);
  return lossCommand(input, actor, 'count-approve', async c => {
    const { rows: [cnt] } = await c.query<CountRow>(
      'select * from pilot_store_counts where id=$1 for update', [id]);
    if (!cnt) throw new ApiError(404, 'Пересчёт не найден');
    if (cnt.status === 'approved') throw new ApiError(409, 'Пересчёт уже подтверждён');
    if (cnt.status !== 'submitted') throw new ApiError(409, 'Пересчёт ещё не отправлен');
    const { version } = await storeStock(c, Number(cnt.store_id));
    if (version !== cnt.version)
      throw new ApiError(409, 'После начала пересчёта были движения. Пересчёт устарел');
    const snapshot = cnt.snapshot;
    const counted = new Map((cnt.counted ?? []).map(x => [Number(x.allocationId), Number(x.counted)]));
    const adjustments = [];
    for (const line of snapshot) {
      const cQty = counted.get(line.allocationId);
      if (cQty == null) throw new ApiError(409, 'Пересчёт неполный');
      const delta = cQty - line.expected;
      if (!delta) continue;
      if (line.expected + delta < line.frozen)
        throw new ApiError(409, 'Пересчёт уменьшает остаток ниже карантина: ' + line.name);
      const kind = delta > 0 ? 'surplus' : 'shortage';
      const eventKey = `count:${id}:${line.allocationId}:${kind}`;
      const { rows: [ev] } = await c.query(`insert into pilot_store_events
        (allocation_id,batch_id,kind,qty,reason_code,reason,command_key,actor_id)
        values($1,$2,$3,$4,'count',$5,$6,$7) returning id`,
        [line.allocationId, line.batchId, kind, Math.abs(delta), reason, eventKey, actor.id]);
      const eventId = Number(ev.id);
      await recordMovement(c, { batchId: line.batchId, kind, qty: Math.abs(delta), location: 'store',
        storeId: cnt.store_id, allocationId: line.allocationId, commandKey: eventKey, actorId: actor.id,
        reasonCode: 'count', reason, details: { countId: id, eventId } });
      adjustments.push({ allocationId: line.allocationId, kind, qty: Math.abs(delta), delta, eventId });
    }
    const result = { id, status: 'approved', adjustments };
    await c.query(`update pilot_store_counts set status='approved',decision_key=$2,decision_reason=$3,
      approved_by=$4,approved_at=clock_timestamp(),result=$5 where id=$1`,
      [id, commandKey(input), reason, actor.id, JSON.stringify(result)]);
    await auditTx(c, actor, {
      action: 'approve', entity: 'store', entityId: cnt.store_id,
      title: 'Слепой пересчёт · подтверждён', details: { id, reason, adjustments },
    });
    return result;
  });
}

function countView(cnt: CountRow, blind: boolean) {
  const counted = new Map((cnt.counted ?? []).map(x => [Number(x.allocationId), Number(x.counted)]));
  const items = cnt.snapshot.map(line => {
    const actual = counted.has(line.allocationId) ? counted.get(line.allocationId)! : null;
    const base = blindLine(line);
    if (blind) return actual == null ? base : { ...base, counted: actual };
    return { ...base, expected: line.expected, frozen: line.frozen, counted: actual,
      delta: actual == null ? null : actual - line.expected };
  });
  return {
    id: cnt.id, storeId: cnt.store_id, status: cnt.status, startedAt: cnt.started_at,
    submittedAt: cnt.submitted_at, approvedAt: cnt.approved_at, reason: cnt.decision_reason,
    result: cnt.result, items,
  };
}

export async function counts(actor: AuthUser, storeFilter?: number | null) {
  const storeId = actor.storeId != null ? actor.storeId : storeFilter ?? null;
  const { rows } = await pool.query<CountRow>(`
    select * from pilot_store_counts
    where ($1::int is null or store_id=$1) and status<>'cancelled'
    order by id desc limit 30`, [storeId]);
  return rows.map(cnt => countView(cnt, actor.storeId != null && cnt.status !== 'approved'));
}

export async function countById(actor: AuthUser, id: number) {
  const { rows: [cnt] } = await pool.query<CountRow>(
    'select * from pilot_store_counts where id=$1', [id]);
  if (!cnt || (actor.storeId != null && cnt.store_id !== actor.storeId)) throw new ApiError(404, 'Пересчёт не найден');
  return countView(cnt, actor.storeId != null && cnt.status !== 'approved');
}

export async function stockRows(storeId: number | null) {
  const { rows } = await pool.query(`
    select h.allocation_id::int as "allocationId", h.store_id::int as "storeId", s.name as store,
      concat(d.doc_year,'-',d.doc_no) as number, d.delivery_date::text as date,
      h.batch_id::int as "batchId", h.sku_id::int as "skuId",
      concat_ws(' · ',line->>'name',line->>'packName') as name,
      b.expires_on::text as "expiresOn", h.accepted::int, h.on_hand::int as "onHand",
      h.frozen::int, h.available::int, h.written_off::int as "writtenOff",
      h.returned_center::int as "returnedCenter", h.adjusted::int, h.blocked,
      h.in_transit::int as "inTransit"
    from pilot_store_balances h join stores s on s.id=h.store_id
    join pilot_allocations a on a.id=h.allocation_id join order_documents d on d.id=a.document_id
    join pilot_batches b on b.id=h.batch_id join pilot_order_versions v on v.id=a.version_id
    join lateral jsonb_array_elements(v.lines) line on (line->>'packagingId')::int=h.sku_id
    where ($1::int is null or h.store_id=$1)
    order by h.store_id, b.expires_on, h.allocation_id`, [storeId]);
  return rows;
}

export async function lossEvents(storeId: number | null, allocationId: number | null) {
  const { rows } = await pool.query(`
    select e.id::int, e.allocation_id as "allocationId", e.batch_id as "batchId", e.kind, e.qty::int,
      e.reason_code as "reasonCode", e.reason, e.created_at as "createdAt", u.login,
      coalesce(u.full_name,u.login) as "userName", d.store_id as "storeId"
    from pilot_store_events e join pilot_allocations a on a.id=e.allocation_id
    join order_documents d on d.id=a.document_id left join users u on u.id=e.actor_id
    where ($1::int is null or d.store_id=$1) and ($2::int is null or e.allocation_id=$2)
    order by e.id desc limit 100`, [storeId, allocationId]);
  return rows;
}

export const recallsList = async () => (await pool.query(`
  select r.id::int, r.source_lot_id::int as "sourceLotId", r.lot_ids, r.batch_ids, r.reason,
    r.created_at as "createdAt", r.released_at as "releasedAt", r.release_reason as "releaseReason",
    u.login
  from pilot_recalls r left join users u on u.id=r.actor_id order by r.id desc limit 50`)).rows;
