import { createHash } from 'crypto';
import type { PoolClient } from 'pg';
import { pool, tx } from '../db';
import { ApiError, reqInt, reqStr } from '../http';
import type { AuthUser } from './auth';
import { auditTx } from './audit';
import { lotDate } from './lot-parts';

export type Input = Record<string, unknown>;

const LOCAL_DAY = "(clock_timestamp() at time zone 'Europe/Belgrade')::date";
const HOLD_CODES = ['spoilage', 'expiry', 'breakage', 'recall', 'other'];
const RELEASE_CODES = ['checked_ok', 'mistake', 'other'];
const WRITE_CODES = ['spoilage', 'expiry', 'breakage', 'recall', 'other'];

export const MOVEMENT_KINDS = ['produce', 'consume_prep', 'reserve', 'unreserve', 'ship', 'receive',
  'return_center', 'hold', 'release', 'writeoff', 'surplus', 'shortage'] as const;
const MOVEMENT_LOCATIONS = ['central', 'transit', 'store'];

// ---------- запись и чтение журнала движений ----------

export interface MovementInput {
  batchId: number;
  kind: string;
  // Дельту пересчёта передаём строкой numeric, без промежуточного округления JS.
  qty: number | string;
  location: 'central' | 'transit' | 'store';
  storeId?: number | null;
  allocationId?: number | null;
  reasonCode?: string | null;
  reason?: string | null;
  commandKey: string;
  actorId?: number | null;
  details?: Record<string, unknown>;
}

/** Вставка строки журнала в текущую транзакцию. Ошибка откатывает всю операцию. */
export async function recordMovement(c: PoolClient, m: MovementInput): Promise<number> {
  const { rows: [row] } = await c.query(`insert into pilot_batch_movements
    (batch_id,kind,qty,location,store_id,allocation_id,reason_code,reason,command_key,actor_id,details)
    values($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11) returning id`,
    [m.batchId, m.kind, m.qty, m.location, m.storeId ?? null, m.allocationId ?? null,
      m.reasonCode ?? null, m.reason ?? null, m.commandKey, m.actorId ?? null,
      JSON.stringify(m.details ?? {})]);
  return Number(row.id);
}

export interface MovementFilters {
  batchId?: number;
  kind?: string;
  location?: string;
  storeId?: number;
  q?: string;
  from?: string;
  to?: string;
  limit: number;
}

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

export function parseMovementFilters(query: Record<string, unknown> = {}): MovementFilters {
  const kind = queryText(query.kind, 'kind');
  if (kind && !(MOVEMENT_KINDS as readonly string[]).includes(kind))
    throw new ApiError(400, 'Неизвестный вид движения');
  const location = queryText(query.location, 'location');
  if (location && !MOVEMENT_LOCATIONS.includes(location))
    throw new ApiError(400, 'Неизвестный склад движения');
  const from = lotDate(query.from);
  const to = lotDate(query.to);
  if (from && to && from > to) throw new ApiError(400, 'Начало периода позже его окончания');
  return {
    batchId: queryId(query.batchId, 'batchId'),
    kind,
    location,
    storeId: queryId(query.storeId, 'storeId'),
    q: queryText(query.q, 'q'),
    from,
    to,
    limit: parseLimit(query.limit, 200),
  };
}

function likePattern(term: string) {
  return '%' + term.replace(/[!_%]/g, ch => '!' + ch) + '%';
}

const MOVEMENT_SELECT = `
  m.id::float8 as id, m.batch_id::int as "batchId",
  b.facts->>'name' as "batchName",
  case when b.sku_id is null then 'prep' else 'sku' end as "batchKind",
  b.facts->>'unit' as unit,
  m.kind, m.qty::float8 as qty, m.location,
  m.store_id::int as "storeId", s.name as store,
  m.allocation_id::int as "allocationId",
  m.reason_code as "reasonCode", m.reason,
  m.command_key as "commandKey",
  u.login as "actorLogin",
  coalesce(nullif(btrim(u.full_name), ''), u.login) as "actorName",
  m.details, m.created_at as "createdAt"
`;

async function queryMovements(c: PoolClient, filters: MovementFilters) {
  const parts: string[] = [];
  const params: unknown[] = [];
  const add = (value: unknown) => {
    params.push(value);
    return '$' + params.length;
  };
  if (filters.batchId != null) parts.push('m.batch_id = ' + add(filters.batchId) + '::int');
  if (filters.kind) parts.push('m.kind = ' + add(filters.kind));
  if (filters.location) parts.push('m.location = ' + add(filters.location));
  if (filters.storeId != null) parts.push('m.store_id = ' + add(filters.storeId) + '::int');
  if (filters.q) {
    const exact = add(filters.q);
    const pattern = add(likePattern(filters.q));
    parts.push(`(b.facts->>'name' ilike ${pattern} escape '!' or b.id::text = ${exact})`);
  }
  if (filters.from) parts.push(`(m.created_at at time zone 'Europe/Belgrade')::date >= ${add(filters.from)}::date`);
  if (filters.to) parts.push(`(m.created_at at time zone 'Europe/Belgrade')::date <= ${add(filters.to)}::date`);
  const where = parts.length ? 'where ' + parts.join(' and ') : '';
  const { rows } = await c.query(`select ${MOVEMENT_SELECT}
    from pilot_batch_movements m
    join pilot_batches b on b.id = m.batch_id
    left join stores s on s.id = m.store_id
    left join users u on u.id = m.actor_id
    ${where}
    order by m.id desc limit $${params.length + 1}`, [...params, filters.limit]);
  return rows;
}

export async function movements(query: Record<string, unknown> = {}) {
  const filters = parseMovementFilters(query);
  return tx(async c => {
    await c.query('set transaction isolation level repeatable read read only');
    return queryMovements(c, filters);
  });
}

export async function batchMovements(c: PoolClient, batchId: number, limit = 50) {
  return queryMovements(c, { batchId, limit });
}

// ---------- идемпотентность центральных операций ----------

function commandKey(input: Input) {
  const key = reqStr(input, 'key');
  if (!/^[a-zA-Z0-9_.:-]{8,128}$/.test(key)) throw new ApiError(400, 'Неверный ключ операции');
  return key;
}

function reasonText(input: Input) {
  const reason = reqStr(input, 'reason');
  const length = [...reason].length;
  if (length < 3 || length > 500 || reason.includes('\0'))
    throw new ApiError(400, 'Укажите основание от 3 до 500 символов');
  return reason;
}

function reasonCode(input: Input, allowed: string[]) {
  const code = reqStr(input, 'reasonCode');
  if (!allowed.includes(code)) throw new ApiError(400, 'Неизвестное основание операции');
  return code;
}

function positiveQty(input: Input) {
  const raw = input.qty;
  if (typeof raw !== 'number' && (typeof raw !== 'string' || !/^\d+(?:\.\d+)?$/.test(raw.trim())))
    throw new ApiError(400, 'Укажите положительное количество');
  const n = Number(raw);
  if (!Number.isFinite(n) || n <= 0) throw new ApiError(400, 'Укажите положительное количество');
  return n;
}

function commandId(input: Input, field: string) {
  if (typeof input[field] !== 'number' && typeof input[field] !== 'string')
    throw new ApiError(400, 'Укажите целый номер');
  const id = reqInt(input, field);
  if (id < 1 || id > 2147483647) throw new ApiError(404, 'Запись не найдена');
  return id;
}

export function centralCommand(
  input: Input, actor: AuthUser, op: string, run: (c: PoolClient, key: string) => Promise<object>,
) {
  const key = commandKey(input);
  const request = { input, op, actor: actor.id };
  return tx(async c => {
    await c.query('select pg_advisory_xact_lock(71011,hashtext($1))', [key]);
    const { rows: [old] } = await c.query(
      'select request=$2::jsonb same,result from pilot_finished_commands where command_key=$1', [key, request]);
    if (old) {
      if (!old.same) throw new ApiError(409, 'Ключ использован для другой операции');
      return old.result as object;
    }
    if (key.startsWith('ccount:')) throw new ApiError(400, 'Ключ зарезервирован для результатов пересчёта');
    const result = await run(c, key);
    await c.query('insert into pilot_finished_commands(command_key,request,result) values($1,$2,$3)',
      [key, request, result]);
    return result;
  });
}

// ---------- операции центрального склада ----------

interface BalanceRow {
  remaining: number;
  reserved: number;
  frozen: number;
}

async function centralEventOp(input: Input, actor: AuthUser, kind: 'hold' | 'release' | 'writeoff') {
  const batchId = commandId(input, 'batchId');
  const qty = positiveQty(input);
  const codes = kind === 'release' ? RELEASE_CODES : kind === 'hold' ? HOLD_CODES : WRITE_CODES;
  const code = reasonCode(input, codes);
  const reason = reasonText(input);
  return centralCommand(input, actor, kind, async (c, key) => {
    const { rows: [b] } = await c.query(
      "select id, sku_id from pilot_batches where id=$1 and location_code='central' for update", [batchId]);
    if (!b) throw new ApiError(404, 'Партия не найдена');
    if (b.sku_id != null && !Number.isSafeInteger(qty))
      throw new ApiError(400, 'Для партии SKU укажите целое количество');
    const returning = `returning remaining::float8 as remaining, reserved::float8 as reserved,
      frozen::float8 as frozen`;
    let updated: BalanceRow | undefined;
    if (kind === 'hold') {
      ({ rows: [updated] } = await c.query<BalanceRow>(`update pilot_batches
        set frozen=frozen+$2::numeric where id=$1 and remaining-reserved-frozen >= $2::numeric ${returning}`,
        [batchId, qty]));
      if (!updated) throw new ApiError(409, 'Недостаточно доступного остатка для карантина');
    } else if (kind === 'release') {
      ({ rows: [updated] } = await c.query<BalanceRow>(`update pilot_batches
        set frozen=frozen-$2::numeric where id=$1 and frozen >= $2::numeric ${returning}`,
        [batchId, qty]));
      if (!updated) throw new ApiError(409, 'В карантине недостаточно количества');
    } else {
      ({ rows: [updated] } = await c.query<BalanceRow>(`update pilot_batches
        set remaining=remaining-$2::numeric, frozen=frozen-$2::numeric
        where id=$1 and frozen >= $2::numeric ${returning}`,
        [batchId, qty]));
      if (!updated) throw new ApiError(409, 'В карантине недостаточно количества');
    }
    const { rows: [ev] } = await c.query(`insert into pilot_central_events
      (batch_id,kind,qty,reason_code,reason,command_key,actor_id)
      values($1,$2,$3,$4,$5,$6,$7) returning id`,
      [batchId, kind, qty, code, reason, key, actor.id]);
    const eventId = Number(ev.id);
    await recordMovement(c, {
      batchId, kind, qty, location: 'central', reasonCode: code, reason,
      commandKey: key, actorId: actor.id, details: { eventId },
    });
    // Снятие частичного карантина не отменяет ни отзыв всей партии, ни её срок годности.
    const { rows: [balance] } = await c.query(
      'select central_available from pilot_finished_balances where batch_id=$1', [batchId]);
    const result = {
      id: eventId, batchId, kind, qty, reasonCode: code, reason,
      remaining: updated!.remaining, reserved: updated!.reserved, frozen: updated!.frozen,
      centralAvailable: balance.central_available,
    };
    const title = kind === 'hold' ? 'Карантин склада · партия №'
      : kind === 'release' ? 'Снятие с карантина склада · партия №'
      : 'Списание со склада · партия №';
    await auditTx(c, actor, {
      action: kind === 'hold' ? 'post' : 'adjust',
      entity: 'batch', entityId: batchId, title: title + batchId,
      details: { ...result },
    });
    return result;
  });
}

export const centralHold = (input: Input, actor: AuthUser) => centralEventOp(input, actor, 'hold');
export const centralRelease = (input: Input, actor: AuthUser) => centralEventOp(input, actor, 'release');
export const centralWriteoff = (input: Input, actor: AuthUser) => centralEventOp(input, actor, 'writeoff');

// ---------- слепой пересчёт центрального склада ----------

interface CentralSnapshotLine {
  batchId: number; name: string | null; kind: 'sku' | 'prep'; unit: string | null;
  expiresOn: string; producedOn: string; qty: number; expected: number; reserved: number; frozen: number;
}

interface CentralCountRow {
  id: number; status: string; command_key: string; started_by: number; started_at: string;
  version: string; snapshot: CentralSnapshotLine[]; submit_key: string | null;
  counted: { batchId: number; counted: number; deltaExact?: string }[] | null; submitted_by: number | null;
  submitted_at: string | null; decision_key: string | null; decision_reason: string | null;
  approved_by: number | null; approved_at: string | null; result: unknown;
}

interface CentralStateRow {
  batchId: number; name: string | null; kind: 'sku' | 'prep'; unit: string | null;
  expiresOn: string; producedOn: string; qty: number; expected: number; reserved: number; frozen: number;
  remainingExact: string; reservedExact: string; frozenExact: string; held: boolean;
  expiresOnRaw: string; producedOnRaw: string; lastMovement: string | null;
}

async function centralStock(c: PoolClient) {
  // Читаем день и журнал отдельными операторами после ожидания блокировок.
  // Резерв со снятием или карантин со снятием могут вернуть те же количества.
  await c.query(`select id from pilot_batches where remaining>0 and location_code='central'
    order by id for update`);
  const { rows: [day] } = await c.query(`select ${LOCAL_DAY}::text as today`);
  const { rows } = await c.query<CentralStateRow>(`select b.id::int as "batchId",
      b.facts->>'name' as name,
      case when b.sku_id is null then 'prep' else 'sku' end as kind,
      b.facts->>'unit' as unit,
      b.expires_on::text as "expiresOn",
      b.produced_on::text as "producedOn",
      b.qty::float8 as qty,
      b.remaining::float8 as expected,
      b.reserved::float8 as reserved,
      b.frozen::float8 as frozen,
      b.remaining::text as "remainingExact",
      b.reserved::text as "reservedExact",
      b.frozen::text as "frozenExact",
      b.held,
      (select m.id::text from pilot_batch_movements m where m.batch_id=b.id
        and m.location in ('central','transit') order by m.id desc limit 1) as "lastMovement",
      b.expires_on::text as "expiresOnRaw",
      b.produced_on::text as "producedOnRaw"
    from pilot_batches b
    where b.remaining > 0 and b.location_code = 'central'
    order by b.id`);
  const state = rows
    .map(r => ({
      id: Number(r.batchId), remaining: r.remainingExact, reserved: r.reservedExact,
      frozen: r.frozenExact, held: r.held, expires_on: r.expiresOnRaw, produced_on: r.producedOnRaw,
      lastMovement: r.lastMovement, qty: r.qty,
    }))
    .sort((a, b) => a.id - b.id);
  const version = createHash('sha256')
    .update(JSON.stringify({ day: day.today, rows: state }))
    .digest('hex');
  const lines: CentralSnapshotLine[] = rows
    .map(r => ({
      batchId: Number(r.batchId), name: r.name, kind: r.kind, unit: r.unit,
      expiresOn: r.expiresOn, producedOn: r.producedOn, qty: Number(r.qty),
      expected: Number(r.expected), reserved: Number(r.reserved), frozen: Number(r.frozen),
    }))
    .sort((a, b) => a.batchId - b.batchId);
  return { version, lines };
}

function blindLine(line: CentralSnapshotLine) {
  return { batchId: line.batchId, name: line.name, kind: line.kind, unit: line.unit,
    expiresOn: line.expiresOn };
}

function countedItems(input: Input, snapshot: CentralSnapshotLine[]) {
  if (!Array.isArray(input.items)) throw new ApiError(400, 'Передайте пересчитанные позиции');
  const map = new Map<number, number>();
  for (const raw of input.items as Record<string, unknown>[]) {
    if (!raw || typeof raw !== 'object' || Array.isArray(raw))
      throw new ApiError(400, 'Неверная позиция пересчёта');
    const batchId = queryId(raw.batchId, 'batchId');
    if (batchId == null) throw new ApiError(400, 'Укажите номер партии');
    const value = raw.counted;
    const counted = typeof value === 'number' ? value : NaN;
    if (!Number.isFinite(counted) || counted < 0 || counted > 1e9)
      throw new ApiError(400, 'Укажите количество от 0 до 1 000 000 000');
    if (map.has(batchId)) throw new ApiError(400, 'Повторная позиция пересчёта');
    map.set(batchId, counted);
  }
  if (map.size !== snapshot.length || snapshot.some(l => !map.has(l.batchId)))
    throw new ApiError(400, 'Пересчитайте все позиции из списка');
  for (const line of snapshot) {
    if (line.kind === 'sku' && !Number.isSafeInteger(map.get(line.batchId)!))
      throw new ApiError(400, 'Для партии SKU укажите целое количество');
  }
  return snapshot.map(l => ({ batchId: l.batchId, counted: map.get(l.batchId)! }));
}

export function startCentralCount(input: Input, actor: AuthUser) {
  return centralCommand(input, actor, 'count-start', async (c, key) => {
    // Единый порядок блокировок для старта, отправки и утверждения пересчёта.
    await c.query('select pg_advisory_xact_lock(71012, 1)');
    const { version, lines } = await centralStock(c);
    if (!lines.length) throw new ApiError(409, 'На складе нет остатков для пересчёта');
    await c.query("update pilot_central_counts set status='cancelled' where status='counting'");
    const { rows: [cnt] } = await c.query(`insert into pilot_central_counts
      (command_key,started_by,version,snapshot) values($1,$2,$3,$4)
      returning id,started_at`,[key, actor.id, version, JSON.stringify(lines)]);
    await auditTx(c, actor, {
      action: 'post', entity: 'stock', title: 'Слепой пересчёт склада · начало',
      details: { id: Number(cnt.id), positions: lines.length },
    });
    return { id: Number(cnt.id), status: 'counting', startedAt: cnt.started_at,
      items: lines.map(blindLine) };
  });
}

export function submitCentralCount(input: Input, actor: AuthUser) {
  const id = commandId(input, 'id');
  return centralCommand(input, actor, 'count-submit', async (c, key) => {
    await c.query('select pg_advisory_xact_lock(71012, 1)');
    const { rows: [cnt] } = await c.query<CentralCountRow>(
      'select * from pilot_central_counts where id=$1 for update', [id]);
    if (!cnt || cnt.status === 'cancelled') throw new ApiError(404, 'Пересчёт не найден');
    if (cnt.status === 'approved') throw new ApiError(409, 'Пересчёт уже подтверждён');
    if (cnt.status === 'submitted') throw new ApiError(409, 'Пересчёт уже отправлен');
    const snapshot = cnt.snapshot;
    const counted = countedItems(input, snapshot);
    const { version } = await centralStock(c);
    if (version !== cnt.version)
      throw new ApiError(409, 'Остатки изменились после начала пересчёта. Начните новый пересчёт');
    // Для дробных заготовок разность в JS может оказаться больше свободного
    // количества. Сохраняем точную разницу из PostgreSQL для экрана, акта и журнала.
    await c.query(`update pilot_central_counts set status='submitted',submit_key=$2,
      counted=(select jsonb_agg(jsonb_build_object('batchId',b.id,'counted',i.counted,
            'deltaExact',(i.counted-b.remaining)::text) order by b.id)
        from jsonb_to_recordset($3::jsonb) as i("batchId" int, counted numeric)
        join pilot_batches b on b.id=i."batchId"),
      submitted_by=$4,submitted_at=clock_timestamp() where id=$1`,
      [id, key, JSON.stringify(counted), actor.id]);
    await auditTx(c, actor, {
      action: 'post', entity: 'stock', title: 'Слепой пересчёт склада · отправлен',
      details: { id, positions: counted.length },
    });
    return { id, status: 'submitted' };
  });
}

export function approveCentralCount(input: Input, actor: AuthUser) {
  const id = commandId(input, 'id');
  const reason = reasonText(input);
  return centralCommand(input, actor, 'count-approve', async (c, key) => {
    await c.query('select pg_advisory_xact_lock(71012, 1)');
    const { rows: [cnt] } = await c.query<CentralCountRow>(
      'select * from pilot_central_counts where id=$1 for update', [id]);
    if (!cnt) throw new ApiError(404, 'Пересчёт не найден');
    if (cnt.status === 'approved') throw new ApiError(409, 'Пересчёт уже подтверждён');
    if (cnt.status !== 'submitted') throw new ApiError(409, 'Пересчёт ещё не отправлен');
    const { version } = await centralStock(c);
    if (version !== cnt.version)
      throw new ApiError(409, 'После начала пересчёта были движения. Пересчёт устарел');
    const snapshot = cnt.snapshot;
    const counted = new Map((cnt.counted ?? []).map(x => [x.batchId, x]));
    const adjustments: { batchId: number; kind: 'surplus' | 'shortage'; qty: number;
      delta: number; eventId: number }[] = [];
    for (const line of snapshot) {
      const item = counted.get(line.batchId);
      if (item?.deltaExact == null) throw new ApiError(409, 'Пересчёт неполный');
      const delta = Number(item.deltaExact);
      if (!delta) continue;
      if (item.counted > line.qty)
        throw new ApiError(409, 'Пересчёт превышает выпущенное количество: ' +
          (line.name ?? line.batchId));
      const updated = await c.query(`update pilot_batches set remaining=$2::numeric
        where id=$1 and $2::numeric between reserved+frozen and qty`, [line.batchId, item.counted]);
      if (!updated.rowCount)
        throw new ApiError(409, 'Пересчёт уменьшает остаток ниже резерва или карантина: ' +
          (line.name ?? line.batchId));
      const kind = delta > 0 ? 'surplus' : 'shortage';
      const qty = item.deltaExact.replace(/^-/, '');
      const eventKey = `ccount:${id}:${line.batchId}:${kind}`;
      const { rows: [ev] } = await c.query(`insert into pilot_central_events
        (batch_id,kind,qty,reason_code,reason,command_key,actor_id)
        values($1,$2,$3,'count',$4,$5,$6) returning id`,
        [line.batchId, kind, qty, reason, eventKey, actor.id]);
      const eventId = Number(ev.id);
      await recordMovement(c, {
        batchId: line.batchId, kind, qty, location: 'central',
        reasonCode: 'count', reason, commandKey: eventKey, actorId: actor.id,
        details: { countId: id },
      });
      adjustments.push({ batchId: line.batchId, kind, qty: Number(qty), delta, eventId });
    }
    const result = { id, status: 'approved', adjustments };
    await c.query(`update pilot_central_counts set status='approved',decision_key=$2,decision_reason=$3,
      approved_by=$4,approved_at=clock_timestamp(),result=$5 where id=$1`,
      [id, key, reason, actor.id, JSON.stringify(result)]);
    await auditTx(c, actor, {
      action: 'approve', entity: 'stock', title: 'Слепой пересчёт склада · подтверждён',
      details: { id, reason, adjustments },
    });
    return result;
  });
}

function countView(cnt: CentralCountRow, blind: boolean) {
  const counted = new Map((cnt.counted ?? []).map(x => [x.batchId, x]));
  const items = cnt.snapshot.map(line => {
    const item = counted.get(line.batchId);
    const actual = item?.counted ?? null;
    const base = blindLine(line);
    if (blind) return actual == null ? base : { ...base, counted: actual };
    return { ...base, expected: line.expected, reserved: line.reserved, frozen: line.frozen,
      counted: actual, delta: actual == null ? null : Number(item?.deltaExact ?? (actual - line.expected)) };
  });
  return {
    id: cnt.id, status: cnt.status, startedAt: cnt.started_at, submittedAt: cnt.submitted_at,
    approvedAt: cnt.approved_at, reason: cnt.decision_reason, result: cnt.result, items,
  };
}

function isBlind(actor: AuthUser, cnt: CentralCountRow) {
  return !actor.isAdmin && cnt.status !== 'approved';
}

export async function centralCounts(actor: AuthUser) {
  const { rows } = await pool.query<CentralCountRow>(`
    select * from pilot_central_counts where status <> 'cancelled'
    order by id desc limit 30`);
  return rows.map(cnt => countView(cnt, isBlind(actor, cnt)));
}

export async function centralCountById(actor: AuthUser, id: number) {
  if (id < 1 || id > 2147483647) throw new ApiError(404, 'Пересчёт не найден');
  const { rows: [cnt] } = await pool.query<CentralCountRow>(
    'select * from pilot_central_counts where id=$1', [id]);
  if (!cnt) throw new ApiError(404, 'Пересчёт не найден');
  return countView(cnt, isBlind(actor, cnt));
}
