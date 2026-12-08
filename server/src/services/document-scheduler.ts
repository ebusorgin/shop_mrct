/**
 * Автоматическая фиксация Otpremnica: в 23:59 (по умолчанию) дня доставки документы
 * выписываются снапшотом. Время настраивается в app_settings (ключ documents.issueTime).
 * При старте добираем пропущенные дни за последнюю неделю, если сервис был выключен.
 */
import { pool } from '../db';
import { documentsSettings } from './settings';
import { issueDateDocuments } from './order-documents';

const TZ = 'Europe/Belgrade';

function nowInTz(): { date: string; minutes: number } {
  const parts = new Intl.DateTimeFormat('en-CA', {
    timeZone: TZ, year: 'numeric', month: '2-digit', day: '2-digit',
    hour: '2-digit', minute: '2-digit', hour12: false,
  }).formatToParts(new Date());
  const p = Object.fromEntries(parts.map((x) => [x.type, x.value]));
  return { date: `${p.year}-${p.month}-${p.day}`, minutes: Number(p.hour) * 60 + Number(p.minute) };
}

function addDays(iso: string, delta: number): string {
  const d = new Date(`${iso}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() + delta);
  return d.toISOString().slice(0, 10);
}

/** Догнать дни, когда сервис не работал: всё, что старше сегодня и без снапшота, — выписываем. */
async function catchUpMissing(): Promise<void> {
  const { date } = nowInTz();
  const { rows } = await pool.query<{ d: string }>(
    `select distinct o.delivery_date::text as d
       from store_orders o
      where o.delivery_date between $1::date and ($2::date - 1)
        and not exists (
          select 1 from order_documents d2
           where d2.delivery_date = o.delivery_date and d2.store_id = o.store_id)
      order by 1`,
    [addDays(date, -7), date]
  );
  for (const r of rows) {
    const n = await issueDateDocuments(r.d, null);
    if (n) console.log(`[documents] фиксация ${r.d}: ${n} документов`);
  }
}

let lastIssuedDate = '';

async function tick(): Promise<void> {
  try {
    const settings = await documentsSettings();
    const { date, minutes } = nowInTz();
    const [h, m] = settings.issueTime.split(':').map(Number);
    if (minutes < h * 60 + m) return;
    if (lastIssuedDate === date) return;
    const created = await issueDateDocuments(date, null);
    lastIssuedDate = date;
    if (created) console.log(`[documents] фиксация ${date}: ${created} документов`);
  } catch (e) {
    console.error('[documents] фиксация не удалась:', e instanceof Error ? e.message : e);
  }
}

export function startDocumentScheduler(): void {
  void (async () => {
    try {
      await catchUpMissing();
    } catch (e) {
      console.error('[documents] догон пропущенных дней не удался:', e instanceof Error ? e.message : e);
    }
    await tick();
  })();
  const timer = setInterval(() => void tick(), 30000);
  // не держим процесс живым из-за таймера (сервер и так слушает порт)
  timer.unref?.();
}
