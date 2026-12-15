/**
 * Повторяющееся правило доставок: выбранные дни недели и числа месяца.
 *
 * Хранится не JSON-ом в настройках, а строками справочника delivery_schedule_period,
 * и в даты не разворачивается: в delivery_schedule остаются только ручные отметки,
 * которые с правилом могут и совпадать — это разные источники дня.
 */
import { Pool, PoolClient } from 'pg';
import { pool } from '../db';
import { ApiError } from '../http';

export interface DeliveryRule {
  /** Дни недели по ISO: 1 — понедельник … 7 — воскресенье. */
  weekdays: number[];
  /** Числа месяца 1…31; если числа в месяце нет, оно пропускается. */
  monthDays: number[];
}

/** Вид элемента справочника периодов. */
export type DeliveryPeriodKind = 'weekday' | 'monthday';

const PERIOD_FIELDS: Record<DeliveryPeriodKind, keyof DeliveryRule> = {
  weekday: 'weekdays',
  monthday: 'monthDays',
};

function dayList(value: unknown, field: string, max: number): number[] {
  const invalid = () => new ApiError(400, `Поле «${field}»: нужен массив целых чисел от 1 до ${max}`);
  if (!Array.isArray(value) || value.length > max) throw invalid();
  for (const day of value) {
    if (typeof day !== 'number' || !Number.isInteger(day) || day < 1 || day > max) throw invalid();
  }
  return [...new Set<number>(value)].sort((a, b) => a - b);
}

/** Строгий payload правила: оба поля обязательны, пустые списки означают «выключено». */
export function deliveryRuleInput(body: unknown): DeliveryRule {
  if (body === null || typeof body !== 'object' || Array.isArray(body)) {
    throw new ApiError(400, 'Укажите дни недели и числа месяца для повторяющихся доставок');
  }
  const raw = body as Record<string, unknown>;
  for (const field of ['weekdays', 'monthDays']) {
    if (!Object.prototype.hasOwnProperty.call(raw, field)) {
      throw new ApiError(400, `Поле «${field}» обязательно`);
    }
  }
  return {
    weekdays: dayList(raw.weekdays, 'weekdays', 7),
    monthDays: dayList(raw.monthDays, 'monthDays', 31),
  };
}

/** Активные строки справочника периодов; пустой справочник означает «правило выключено». */
export async function deliveryRule(client: Pool | PoolClient = pool): Promise<DeliveryRule> {
  const { rows } = await client.query<{ kind: DeliveryPeriodKind; value: number }>(
    'select kind, value from delivery_schedule_period where enabled order by kind, value',
    []
  );
  const rule: DeliveryRule = { weekdays: [], monthDays: [] };
  for (const row of rows) rule[PERIOD_FIELDS[row.kind]].push(row.value);
  return rule;
}

/** Правило — это флаги справочника: выбранные значения включаем, остальные снимаем. */
export async function writeDeliveryRule(client: Pool | PoolClient, next: DeliveryRule): Promise<DeliveryRule> {
  await client.query(
    `update delivery_schedule_period
        set enabled = value = any (case kind when 'weekday' then $1::int[] else $2::int[] end)`,
    [next.weekdays, next.monthDays]
  );
  return next;
}

/**
 * Дни доставки от `from` на `days` вперёд: ручные отметки и совпадения правила.
 * Нужны магазину, чтобы посчитать срок закрытия заказа, не зная самого правила.
 */
export async function deliveryDates(from: string, days: number, client: Pool | PoolClient = pool): Promise<string[]> {
  const rule = await deliveryRule(client);
  const { rows } = await client.query<{ dates: string[] }>(
    `select coalesce(array_agg(to_char(delivery_date, 'YYYY-MM-DD') order by delivery_date),
                     '{}'::text[]) as dates
       from delivery_schedule
      where delivery_date >= $1::date`,
    [from]
  );
  const start = new Date(`${from}T00:00:00Z`);
  const horizon = new Date(start.getTime() + days * 86400000).toISOString().slice(0, 10);
  const dates = new Set(rows[0].dates.filter((date) => date <= horizon));
  for (let shift = 0; shift <= days; shift++) {
    const day = new Date(start.getTime() + shift * 86400000);
    const weekday = day.getUTCDay() || 7;
    if (rule.weekdays.includes(weekday) || rule.monthDays.includes(day.getUTCDate())) {
      dates.add(day.toISOString().slice(0, 10));
    }
  }
  return [...dates].sort();
}

/** Является ли дата днём доставки: ручная отметка календаря или совпадение правила. */
export async function isDeliveryDay(date: string, client: Pool | PoolClient = pool): Promise<boolean> {
  const rule = await deliveryRule(client);
  const day = new Date(`${date}T00:00:00Z`);
  const weekday = day.getUTCDay() || 7;
  if (rule.weekdays.includes(weekday) || rule.monthDays.includes(day.getUTCDate())) return true;
  const { rows } = await client.query('select 1 from delivery_schedule where delivery_date = $1::date', [date]);
  return rows.length > 0;
}

/** Ограничения по магазинам на даты: дата → id магазинов в порядке списка (только заданные даты). */
export async function deliveryDateStores(client: Pool | PoolClient = pool): Promise<Record<string, number[]>> {
  const { rows } = await client.query<{ date: string; store_ids: number[] }>(
    `select to_char(delivery_date, 'YYYY-MM-DD') as date, store_ids
       from delivery_date_stores
      order by delivery_date`
  );
  return Object.fromEntries(rows.map((row) => [row.date, (row.store_ids ?? []).map(Number)]));
}

/** Разрешённые магазины даты: null — ограничения нет (могут все активные). */
export async function allowedStoreIds(date: string, client: Pool | PoolClient = pool): Promise<number[] | null> {
  const { rows } = await client.query<{ store_ids: number[] }>(
    'select store_ids from delivery_date_stores where delivery_date = $1::date',
    [date]
  );
  return rows.length ? (rows[0].store_ids ?? []).map(Number) : null;
}

