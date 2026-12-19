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
import { lockDeliveryDate } from './accounting-guards';
import { tx } from '../db';

/** Следующий номер для года: атомарный upsert строки счётчика. */
async function nextDocNo(client: PoolClient, year: number): Promise<number> {
  const { rows } = await client.query<{ last_no: string }>(
    `insert into doc_counters (doc_year, last_no)
     values ($1, 1)
     on conflict (doc_year) do update
       set last_no = doc_counters.last_no + 1,
           updated_at = now()
     returning last_no`,
    [year]
  );
  return Number(rows[0].last_no);
}

/**
 * Номера для всех заказов даты доставки — подряд в порядке печати документов
 * (код магазина, затем id). Вызывается при построении отчёта, списании и выписке;
 * строки блокируются, чтобы параллельная печать не выдала номер дважды.
 * Нумеруется вся дата целиком, даже если отчёт открыт по одному магазину.
 * Уже выписанная дата не переставляется: снапшот order_documents подписан.
 *
 * Номера, выданные до смены схемы (в порядке сохранений), здесь выстраиваются
 * заново: новый ряд = существующие номера даты + свежие из счётчика, по возрастанию.
 */
export async function ensureDeliveryDocNumbers(deliveryDate: string): Promise<number> {
  return tx(async (client) => {
    await lockDeliveryDate(client, deliveryDate);
    const issued = await client.query(
      'select 1 from order_documents where delivery_date = $1::date limit 1',
      [deliveryDate]
    );
    if (issued.rows.length) return 0;

    const { rows } = await client.query<{ id: number; doc_year: number; doc_no: string | null }>(
      `select o.id, extract(year from o.delivery_date)::int as doc_year, o.doc_no::text as doc_no
         from store_orders o
         join stores s on s.id = o.store_id
        where o.delivery_date = $1::date
          and o.delivery_date >= current_date
        order by s.code, o.id
          for update of o`,
      [deliveryDate]
    );
    if (!rows.length) return 0;

    // Номера, уже закреплённые за датой, и новые из счётчика — один возрастающий ряд.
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

    if (rows.every((row, i) => row.doc_no != null && Number(row.doc_no) === numbers[i])) return assigned;

    // Номера переставляются местами, поэтому сначала освобождаем их:
    // иначе уникальный индекс (doc_year, doc_no) сработает на промежуточном состоянии.
    await client.query(
      'update store_orders set doc_no = null where delivery_date = $1::date and doc_no is not null',
      [deliveryDate]
    );
    for (let i = 0; i < rows.length; i++) {
      await client.query(
        'update store_orders set doc_no = $2, doc_year = $3 where id = $1',
        [Number(rows[i].id), numbers[i], Number(rows[i].doc_year)]
      );
    }
    return assigned;
  });
}
