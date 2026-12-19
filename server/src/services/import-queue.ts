/**
 * Фоновая очередь «Умного прихода».
 *
 * Фото уже сохранены в uploads, задание лежит в import_jobs. Воркер берёт по одному
 * заданию (Qoder CLI нельзя запускать пачкой), разбирает тем же конвейером, что и
 * синхронный /api/import/parse-cli, и кладёт результат в result. Закрытый браузер
 * на разбор не влияет.
 *
 * При старте сервиса зависшие в parsing задания возвращаются в queued: процесс мог
 * умереть посреди разбора, а фото и сам документ никуда не делись.
 *
 * Если падает сам ИИ (модель недоступна у провайдера), задание возвращается в queued,
 * а очередь засыпает на OUTAGE_PAUSE_MS и просыпается сама — иначе 25 документов
 * сгорают за 15 минут, ничего не разобрав.
 */
import * as fs from 'fs';
import * as path from 'path';
import { pool } from '../db';
import { config } from '../config';
import { runInvoiceParseCli, type ParseCliSavedFile } from '../routes/import';
import { isCliOutage } from './qoder-cli';
import type { Actor } from './audit';

export interface ImportJobFile {
  stored: string;
  name: string;
  mime: string;
}

interface ClaimedJob {
  id: number;
  files: ImportJobFile[];
  userId: number | null;
  login: string | null;
  fullName: string | null;
}

let running = false;
let wakeTimer: NodeJS.Timeout | null = null;
let pendingKick = false;
/** До этого момента очередь спит: ИИ у провайдера лежит, глупо сжигать задания одно за другим. */
let outageUntil = 0;

export const OUTAGE_PAUSE_MS = 10 * 60_000;

/** Поставить воркер в очередь (не блокирует HTTP-запрос). Повторные вызовы схлопываются. */
export function kickImportQueue(delayMs = 50): void {
  if (!config.jobs.importQueue) return;
  if (running) {
    pendingKick = true;
    return;
  }
  if (wakeTimer) return;
  wakeTimer = setTimeout(() => {
    wakeTimer = null;
    void drain();
  }, Math.max(0, delayMs));
  wakeTimer.unref?.();
}

/** Запуск при старте сервиса: вернуть прерванные задания и начать разбор. */
export async function startImportQueue(): Promise<void> {
  await pool.query(
    `update import_jobs
        set status = 'queued', started_at = null, updated_at = now()
      where status = 'parsing'`
  );
  kickImportQueue(100);
}

async function claimNext(): Promise<ClaimedJob | null> {
  if (Date.now() < outageUntil) return null;
  const { rows } = await pool.query<ClaimedJob>(
    `with next as (
       select id from import_jobs where status = 'queued' order by id limit 1 for update skip locked
     )
     update import_jobs j
        set status = 'parsing', started_at = now(), updated_at = now()
        from next
      where j.id = next.id
      returning j.id, j.files, j.created_by as "userId"`
  );
  const job = rows[0];
  if (!job) return null;
  if (job.userId) {
    const { rows: u } = await pool.query<{ login: string; fullName: string }>(
      `select login, full_name as "fullName" from users where id = $1`,
      [job.userId]
    );
    job.login = u[0]?.login ?? null;
    job.fullName = u[0]?.fullName ?? null;
  }
  return job;
}

async function processJob(job: ClaimedJob): Promise<void> {
  const actor: Actor = job.userId
    ? { id: job.userId, login: job.login ?? '', fullName: job.fullName ?? '' }
    : null;
  try {
    const files: ParseCliSavedFile[] = (Array.isArray(job.files) ? job.files : []).map((f) => {
      const abs = path.resolve(config.uploadsDir, String(f.stored));
      if (!abs.startsWith(path.resolve(config.uploadsDir) + path.sep)) {
        throw new Error(`Некорректное имя файла в задании: ${f.stored}`);
      }
      return { fileName: String(f.name || f.stored), mime: String(f.mime || ''), buf: fs.readFileSync(abs), stored: String(f.stored) };
    });
    if (!files.length) throw new Error('В задании нет файлов');

    const result = await runInvoiceParseCli({ actor, jobId: `job-${job.id}`, files });
    await pool.query(
      `update import_jobs
          set status = 'parsed', result = $2::jsonb, error = null,
              updated_at = now(), finished_at = now()
        where id = $1`,
      [job.id, JSON.stringify(result)]
    );
    const doc = (result as { doc?: { number?: string | null; supplier?: string | null } }).doc;
    console.log(`[import-jobs] #${job.id} разобран: ${doc?.number ?? 'без номера'} ${doc?.supplier ?? ''}`.trim());
  } catch (e) {
    const msg = e instanceof Error ? e.message : String(e);
    const outage = (e as { status?: number })?.status === 503 || isCliOutage(msg);
    console.error(
      `[import-jobs] #${job.id} ${outage ? `ИИ недоступен — пауза очереди ${Math.round(OUTAGE_PAUSE_MS / 60000)} мин:` : 'не разобран:'}`,
      msg
    );
    await pool
      .query(
        outage
          ? `update import_jobs
                set status = 'queued', error = $2, started_at = null, finished_at = null, updated_at = now()
              where id = $1`
          : `update import_jobs
                set status = 'failed', error = $2, updated_at = now(), finished_at = now()
              where id = $1`,
        [job.id, msg.slice(0, 2000)]
      )
      .catch(() => undefined);
    if (outage) outageUntil = Date.now() + OUTAGE_PAUSE_MS;
  }
}

async function drain(): Promise<void> {
  if (running) return;
  running = true;
  try {
    for (;;) {
      const job = await claimNext();
      if (!job) break;
      await processJob(job);
    }
  } catch (e) {
    console.error('[import-jobs] очередь остановилась:', e);
  } finally {
    running = false;
    const paused = outageUntil > Date.now();
    const delay = paused ? outageUntil - Date.now() + 1000 : pendingKick ? 0 : null;
    pendingKick = false;
    if (delay !== null) kickImportQueue(delay);
  }
}
