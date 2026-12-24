/**
 * Нумерация отчётов-отгрузок (Otpremnica): порядковый номер внутри года.
 *
 * Год берётся из delivery_date, поэтому заказ на январь 2027, оформленный
 * в декабре 2026, сразу получает 2027-1. Счётчик года хранится в doc_counters
 * и увеличивается в той же транзакции, что и запись номера: откат транзакции
 * откатывает и номер, поэтому дыр в нумерации не остаётся.
 *
 * Номер не выдаётся ни при сохранении заказа, ни при импорте истории: иначе
 * номера шли бы в порядке сохранений или поступления листов. До выписки номера
 * даты выстраиваются по порядку печати (код магазина, затем id) при первом
 * обращении к отчёту/списанию/выписке; после выписки (когда появились
 * order_documents) они заморожены. Старые заказы без номера сохраняют
 * прежний вид «год-id» в отчёте.
 */
import type { PoolClient } from 'pg';
import { config } from '../config';
import { lockDeliveryDate } from './accounting-guards';
import { tx } from '../db';

/** Следующий номер для года: атомарный upsert строки счётчика. */
async function nextDocNo(client: PoolClient, year: number): Promise<number> {
  for (;;) {
    const { rows } = await client.query<{ last_no: string }>(
      `insert into doc_counters (doc_year, last_no)
       values ($1, 1)
       on conflict (doc_year) do update
         set last_no = doc_counters.last_no + 1,
             updated_at = now()
       returning last_no`,
      [year]
    );
    const candidate = Number(rows[0].last_no);
    if (!config.batch) return candidate;
    // Старые документы без doc_no уже печатались как год-ID. Они сохраняют
    // прежний номер, даже если счётчик за этот год дошёл до их ID позже.
    const occupied = await client.query(`
      select 1 from order_documents where doc_no is null and order_id=$1
        and coalesce(doc_year,extract(year from delivery_date)::int)=$2 limit 1`, [candidate, year]);
    if (!occupied.rowCount) return candidate;
  }
}

/**
 * Номера для всех ещё не выписанных дат года — подряд в порядке печати
 * (дата доставки, код магазина, id). Вызывается при построении отчёта, списании
 * и выписке; строки блокируются, чтобы параллельная печать не выдала номер дважды.
 * Уже выписанная дата не переставляется: снапшот order_documents подписан.
 *
 * Номера, выданные до смены схемы (в порядке сохранений), здесь выстраиваются
 * заново: существующие номера открытых заказов и свежие из счётчика — один
 * возрастающий ряд. Новый заказ более ранней даты сдвигает номера следующих
 * открытых дат, поэтому внутри каждой даты номера остаются непрерывными.
 */
export async function ensureDeliveryDocNumbers(deliveryDate: string): Promise<number> {
  return tx(client=>numberDeliveryTx(client,deliveryDate));
}

// Оба пути выписки вызывают это внутри транзакции документа. Для старых дат
// просмотр оставляет историю нетронутой, но новый документ уже требует номера.
export async function numberShipmentTx(c:PoolClient,date:string,orderId:number) {
  await numberDeliveryTx(c,date);
  const {rows:[order]} = await c.query<{doc_no:string|null;doc_year:number|null}>(
    'select doc_no::text,doc_year from store_orders where id=$1 and delivery_date=$2 for update',[orderId,date]);
  if (!order) throw new Error('Заказ для нумерации не найден');
  const year = Number(date.slice(0,4));
  const docNo = order.doc_no == null ? await nextDocNo(c,year) : Number(order.doc_no);
  if (order.doc_no == null || order.doc_year !== year) {
    await c.query('update store_orders set doc_year=$2,doc_no=$3 where id=$1',[orderId,year,docNo]);
  }
  return {doc_year:year, doc_no:docNo};
}

export async function numberDeliveryTx(client:PoolClient,deliveryDate:string):Promise<number> {
    const year = Number(deliveryDate.slice(0,4));
    // Общий ряд на год: нумерация открытых дат затрагивает все открытые даты.
    await client.query('select pg_advisory_xact_lock(71014, $1)', [year]);
    await lockDeliveryDate(client, deliveryDate);
    const issued = await client.query(
      'select 1 from order_documents where delivery_date = $1::date limit 1',
      [deliveryDate]
    );
    if (issued.rows.length) {
      if (!config.batch) return 0;
      // На уже выписанной дате добавляем только отсутствующие номера новых
      // заказов. Сохранённые номера и старые слепки остаются неизменными.
      const { rows: late } = await client.query<{id:number}>(`
        select o.id from store_orders o join stores s on s.id=o.store_id
        where o.delivery_date=$1 and o.delivery_date>=current_date and o.doc_no is null
          and not exists(select 1 from order_documents d
            where d.delivery_date=o.delivery_date and d.store_id=o.store_id)
        order by s.code,o.id for update of o`, [deliveryDate]);
      for (const order of late) {
        await client.query('update store_orders set doc_year=$2,doc_no=$3 where id=$1',
          [order.id,year,await nextDocNo(client,year)]);
      }
      return late.length;
    }

    const { rows } = await client.query<{ id: number; doc_year: number; doc_no: string | null }>(
      `select o.id, extract(year from o.delivery_date)::int as doc_year, o.doc_no::text as doc_no
         from store_orders o
         join stores s on s.id = o.store_id
        where o.delivery_date >= current_date
          and extract(year from o.delivery_date)::int = $1
          and not exists (
            select 1 from order_documents d
             where d.delivery_date = o.delivery_date and d.store_id = o.store_id)
        order by o.delivery_date, s.code, o.id
          for update of o`,
      [year]
    );
    if (!rows.length) return 0;

    // Номера всех открытых дат года — один возрастающий ряд по порядку печати.
    const numbers: number[] = [];
    for (const row of rows) {
      if (row.doc_no != null) numbers.push(Number(row.doc_no));
    }
    let assigned = 0;
    for (const row of rows) {
      if (row.doc_no == null) {
        numbers.push(await nextDocNo(client, Number(row.doc_year)));
        assigned++;
      }
    }
    numbers.sort((a, b) => a - b);

    if (rows.every((row, i) =>
      row.doc_no != null && Number(row.doc_no) === numbers[i] && Number(row.doc_year) === year)) {
      return assigned;
    }

    // Номера переставляются местами, поэтому сначала освобождаем их:
    // иначе уникальный индекс (doc_year, doc_no) сработает на промежуточном состоянии.
    await client.query(
      'update store_orders set doc_no = null where id = any($1::int[])',
      [rows.map(row => Number(row.id))]
    );
    for (let i = 0; i < rows.length; i++) {
      await client.query(
        'update store_orders set doc_no = $2, doc_year = $3 where id = $1',
        [Number(rows[i].id), numbers[i], Number(rows[i].doc_year)]
      );
    }
    return assigned;
}
