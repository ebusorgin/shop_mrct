/**
 * Фоновый «Умный приход»: задания на распознавание и подтверждение.
 *
 * POST   /api/import/jobs            — принять фото, поставить в очередь, вернуть id
 * GET    /api/import/jobs            — список последних заданий (без байтов)
 * GET    /api/import/jobs/:id        — полный результат разбора
 * POST   /api/import/jobs/:id/confirm— провести накладную по результату задания
 * POST   /api/import/jobs/:id/cancel — отменить задание
 * POST   /api/import/jobs/:id/retry  — повторить неудачный разбор
 * POST   /api/import/jobs/:id/reparse — распознать заново по сохранённым фото
 */
import * as fs from 'fs';
import * as path from 'path';
import { Router } from 'express';
import { pool, tx } from '../db';
import { config } from '../config';
import { ApiError, optNum, reqArr, reqStr, wrap } from '../http';
import { audit, type Actor } from '../services/audit';
import { kickImportQueue, type ImportJobFile } from '../services/import-queue';
import { confirmImport, refreshStoredMatches, type ConfirmImportInput } from './import';

export const importJobsRouter = Router();

type JobStatus = 'queued' | 'parsing' | 'parsed' | 'failed' | 'posted' | 'cancelled';

interface JobRow {
  id: number;
  status: JobStatus;
  files: ImportJobFile[];
  createdBy: number | null;
}

const MIME: Record<string, string> = {
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.gif': 'image/gif',
  '.pdf': 'application/pdf',
};

function mimeOf(storedOrName: string): string {
  return MIME[path.extname(storedOrName).toLowerCase()] ?? 'application/octet-stream';
}

function jobIdParam(raw: string): number {
  const id = Number(raw);
  if (!Number.isInteger(id) || id <= 0) throw new ApiError(400, 'Некорректный номер задания');
  return id;
}

interface InFile {
  fileName: string;
  mime: string;
  base64: string;
}

/** Разобрать тело POST /jobs так же, как /parse-cli: массив files или одиночный файл. */
function parseFilesBody(body: Record<string, unknown>): InFile[] {
  if (Array.isArray(body.files) && body.files.length) {
    return body.files.map((f: Record<string, unknown>, idx) => {
      const fileName = String(reqStr(f, 'fileName')).slice(0, 200) || `фото ${idx + 1}`;
      const mime = (typeof f.mime === 'string' && f.mime) || mimeOf(fileName);
      return { fileName, mime, base64: reqStr(f, 'base64') };
    });
  }
  const fileName = reqStr(body, 'fileName');
  return [{ fileName, mime: (typeof body.mime === 'string' && body.mime) || mimeOf(fileName), base64: reqStr(body, 'base64') }];
}

/** Сохранить пакет фото в uploads; те же лимиты, что у синхронного разбора. */
function saveFiles(list: InFile[]): { saved: ImportJobFile[]; bufs: Buffer[] } {
  if (list.length > 8) throw new ApiError(400, 'Не больше 8 фото на одну накладную');
  const bufs: Buffer[] = [];
  let totalBytes = 0;
  for (const f of list) {
    if (!/^image\/(png|jpeg|jpg|webp|gif)$|^application\/pdf$/.test(f.mime)) {
      throw new ApiError(400, 'Поддерживаются png/jpg/webp/gif и pdf');
    }
    const buf = Buffer.from(f.base64, 'base64');
    if (buf.length < 100) throw new ApiError(400, `Файл «${f.fileName}» пустой`);
    if (buf.length > 15 * 1024 * 1024) throw new ApiError(400, `Файл «${f.fileName}» больше 15 МБ`);
    totalBytes += buf.length;
    bufs.push(buf);
  }
  if (totalBytes > 24 * 1024 * 1024) throw new ApiError(400, 'Пакет фото больше 24 МБ — снимайте ближе и по одному листу');

  fs.mkdirSync(config.uploadsDir, { recursive: true });
  const saved = list.map((f, idx) => {
    const safe = f.fileName.replace(/[^A-Za-z0-9._-]+/g, '_').slice(-40) || 'doc';
    const stored = `${Date.now()}_${Math.random().toString(36).slice(2, 8)}_${safe}`;
    fs.writeFileSync(path.join(config.uploadsDir, stored), bufs[idx]);
    return { stored, name: f.fileName, mime: f.mime };
  });
  return { saved, bufs };
}

importJobsRouter.post(
  '/jobs',
  wrap(async (req, res) => {
    const list = parseFilesBody(req.body ?? {});
    const { saved } = saveFiles(list);
    const { rows } = await pool.query<{ id: number }>(
      `insert into import_jobs (created_by, files) values ($1, $2::jsonb) returning id`,
      [req.user?.id ?? null, JSON.stringify(saved)]
    );
    const id = rows[0].id;
    await audit(req.user, {
      action: 'create',
      entity: 'import_job',
      entityId: id,
      title: `Умный приход · ${saved[0].name}`,
      details: { files: saved.length },
    });
    kickImportQueue();
    res.status(202).json({ id });
  })
);

importJobsRouter.get(
  '/jobs',
  wrap(async (req, res) => {
    const raw = Number(req.query.limit ?? 30);
    const limit = Number.isFinite(raw) ? Math.min(100, Math.max(1, Math.trunc(raw))) : 30;
    const { rows } = await pool.query(
      `select j.id,
              j.status,
              j.created_at as "createdAt",
              j.updated_at as "updatedAt",
              coalesce(u.full_name, u.login, '') as author,
              j.waybill_id as "waybillId",
              w.status as "waybillStatus",
              j.error,
              j.files->0->>'name' as "fileName",
              jsonb_array_length(j.files) as "fileCount",
              j.result->'doc'->>'number' as number,
              j.result->'doc'->>'supplier' as supplier,
              j.result->'doc'->>'date' as "docDate",
              (j.result->'doc'->>'totalSum')::float8 as "totalSum",
              jsonb_array_length(coalesce(j.result->'items', '[]'::jsonb)) as items,
              coalesce((select count(*)
                          from jsonb_array_elements(coalesce(j.result->'items', '[]'::jsonb)) e
                         where e->'match' is not null and e->'match' <> 'null'::jsonb), 0)::int as matched,
              coalesce(jsonb_array_length(j.result->'warnings'), 0)
                + coalesce((select sum(jsonb_array_length(coalesce(e->'warnings', '[]'::jsonb)))
                              from jsonb_array_elements(coalesce(j.result->'items', '[]'::jsonb)) e
                             where coalesce(e->'match'->>'via', '') <> 'code'), 0) as warnings,
              -- Строки, которые нельзя провести без правки: нет количества/единицы,
              -- требуют полного веса (товар весовой, документ в штуках) или единица не распознана.
              coalesce((select count(*)
                          from jsonb_array_elements(coalesce(j.result->'items', '[]'::jsonb)) e
                         where coalesce((e->>'qty')::float8, 0) <= 0
                            or (e->>'unitId') is null
                            or coalesce(e->>'doubt', '') ilike '%полный вес%'
                            or exists (select 1
                                         from jsonb_array_elements_text(coalesce(e->'warnings', '[]'::jsonb)) w
                                        where w ilike '%приход не пройдёт%' or w ilike '%не распознана%')
                       ), 0)::int as blocking,
              coalesce((select sum(coalesce((e->>'lineSum')::float8, 0))
                          from jsonb_array_elements(coalesce(j.result->'items', '[]'::jsonb)) e), 0)::float8 as "linesSum"
         from import_jobs j
         left join users u on u.id = j.created_by
         left join waybills w on w.id = j.waybill_id
        order by j.id desc
        limit $1`,
      [limit]
    );
    // Критичность считаем здесь: «критично» — разбор пустой, суммы не сходятся или есть
    // строки, которые нельзя провести (не хватает веса/единицы); «внимание» — прочие
    // замечания; «ок» — сверять нечего.
    res.json(
      rows.map((r: {
        status: JobStatus;
        items: number;
        warnings: number;
        blocking: number;
        totalSum: number | null;
        linesSum: number | null;
      }) => {
        let critical: 'high' | 'medium' | 'low' | null = null;
        if (r.status === 'failed') critical = 'high';
        else if (r.status === 'parsed' || r.status === 'posted') {
          const items = Number(r.items ?? 0);
          const warnings = Number(r.warnings ?? 0);
          const blocking = Number(r.blocking ?? 0);
          const total = r.totalSum == null ? null : Number(r.totalSum);
          const sum = Number(r.linesSum ?? 0);
          const tol = total != null ? Math.max(1, Math.abs(total) * 0.005) : 0;
          if (items === 0) critical = 'high';
          else if (blocking > 0) critical = 'high';
          else if (total != null && Math.abs(sum - total) > tol) critical = 'high';
          // «внимание» — только когда замечания реально есть; отсутствие напечатанного
          // итога само по себе замечанием не считаем (иначе в колонке «Замечания» 0 и «внимание»)
          else if (warnings > 0) critical = 'medium';
          else critical = 'low';
        }
        return { ...r, critical };
      })
    );
  })
);

importJobsRouter.get(
  '/jobs/:id',
  wrap(async (req, res) => {
    const id = jobIdParam(req.params.id);
    const { rows } = await pool.query(
      `select j.id, j.status, j.created_at as "createdAt", j.updated_at as "updatedAt",
              coalesce(u.full_name, u.login, '') as author,
              j.files, j.result, j.error, j.waybill_id as "waybillId"
         from import_jobs j
         left join users u on u.id = j.created_by
        where j.id = $1`,
      [id]
    );
    if (!rows.length) throw new ApiError(404, 'Задание не найдено');
    const row = rows[0];
    // каталог и псевдонимы могли измениться после разбора — строка, которую склад уже
    // знает, не должна снова предлагать «создать новую» (результат в БД не трогаем)
    if (row.status === 'parsed' && row.result) row.result = await refreshStoredMatches(row.result);
    res.json(row);
  })
);

importJobsRouter.post(
  '/jobs/:id/cancel',
  wrap(async (req, res) => {
    const id = jobIdParam(req.params.id);
    const { rows } = await pool.query<JobRow>(`select id, status, files, created_by as "createdBy" from import_jobs where id = $1`, [id]);
    if (!rows.length) throw new ApiError(404, 'Задание не найдено');
    const status = rows[0].status;
    if (status === 'parsing') throw new ApiError(409, 'Разбор уже идёт — дождитесь результата');
    if (status === 'posted') throw new ApiError(409, 'Накладная уже проведена');
    if (status === 'cancelled') {
      res.json({ ok: true });
      return;
    }
    await pool.query(`update import_jobs set status = 'cancelled', updated_at = now() where id = $1`, [id]);
    await audit(req.user, { action: 'update', entity: 'import_job', entityId: id, title: `Задание #${id} отменено` });
    res.json({ ok: true });
  })
);

importJobsRouter.post(
  '/jobs/:id/retry',
  wrap(async (req, res) => {
    const id = jobIdParam(req.params.id);
    const { rows } = await pool.query<JobRow>(`select id, status, files, created_by as "createdBy" from import_jobs where id = $1`, [id]);
    if (!rows.length) throw new ApiError(404, 'Задание не найдено');
    if (rows[0].status !== 'failed') throw new ApiError(409, 'Повторить можно только неудачный разбор');
    await pool.query(
      `update import_jobs
          set status = 'queued', error = null, started_at = null, finished_at = null, updated_at = now()
        where id = $1`,
      [id]
    );
    kickImportQueue();
    res.json({ ok: true });
  })
);

/**
 * Повторное распознавание по уже загруженным фото: результат разбора сбрасывается,
 * задание встаёт в очередь заново. Проведённые накладные не трогаем — это дало бы дубль.
 */
importJobsRouter.post(
  '/jobs/:id/reparse',
  wrap(async (req, res) => {
    const id = jobIdParam(req.params.id);
    const { rows } = await pool.query<JobRow & { waybillId: number | null }>(
      `select id, status, files, created_by as "createdBy", waybill_id as "waybillId" from import_jobs where id = $1`,
      [id]
    );
    if (!rows.length) throw new ApiError(404, 'Задание не найдено');
    const job = rows[0];
    if (job.status === 'queued' || job.status === 'parsing') throw new ApiError(409, 'Разбор уже идёт — дождитесь результата');
    if (job.status === 'posted') {
      // повторно распознать можно только отменённый приход: действующий дал бы дубль
      const { rows: wb } = await pool.query<{ status: string }>(
        `select status from waybills where id = $1`,
        [job.waybillId]
      );
      if (wb[0]?.status !== 'reversed') {
        throw new ApiError(409, 'Накладная проведена — сначала отмените приход, затем распознайте заново');
      }
    }
    const files = Array.isArray(job.files) ? job.files : [];
    if (!files.length) throw new ApiError(409, 'У задания нет файлов — распознавать нечего');
    const lost = files.filter((f) => {
      const stored = path.basename(String((f as { stored?: string } | null)?.stored ?? ''));
      return !stored || !fs.existsSync(path.join(config.uploadsDir, stored));
    });
    if (lost.length) throw new ApiError(409, `Фото задания не найдены на диске: ${lost.length}`);
    await pool.query(
      `update import_jobs
          set status = 'queued', result = null, error = null, waybill_id = null,
              started_at = null, finished_at = null, updated_at = now()
        where id = $1`,
      [id]
    );
    await audit(req.user, {
      action: 'update',
      entity: 'import_job',
      entityId: id,
      title: `Задание #${id} отправлено на повторное распознавание`,
    });
    kickImportQueue();
    res.json({ ok: true });
  })
);

/** Фото задания с диска: основной лист + дополнительные. */
function loadJobFiles(files: ImportJobFile[]): {
  storedFile: string | null;
  fileBuf: Buffer | null;
  fileMime: string | null;
  extraFiles: { stored: string; name: string; mime: string; data: Buffer }[];
} {
  const clean = (files ?? []).filter(
    (f) => typeof f?.stored === 'string' && /^[A-Za-z0-9._-]+$/.test(f.stored)
  );
  const first = clean[0] ?? null;
  let fileBuf: Buffer | null = null;
  let fileMime: string | null = null;
  if (first) {
    const abs = path.join(config.uploadsDir, first.stored);
    if (fs.existsSync(abs)) {
      fileBuf = fs.readFileSync(abs);
      fileMime = mimeOf(first.stored);
    }
  }
  const extraFiles = clean.slice(1, 9).flatMap((f) => {
    const abs = path.join(config.uploadsDir, f.stored);
    if (!fs.existsSync(abs)) return [];
    return [{ stored: f.stored, name: f.name || f.stored, mime: mimeOf(f.stored), data: fs.readFileSync(abs) }];
  });
  return { storedFile: first?.stored ?? null, fileBuf, fileMime, extraFiles };
}

importJobsRouter.post(
  '/jobs/:id/confirm',
  wrap(async (req, res) => {
    const id = jobIdParam(req.params.id);
    const body = req.body ?? {};
    const number = reqStr(body, 'number');
    const supplier = typeof body.supplier === 'string' ? body.supplier.trim() : '';
    const docDate = typeof body.docDate === 'string' && body.docDate ? body.docDate : null;
    const rawItems = reqArr(body, 'items');
    const currency = typeof body.currency === 'string' ? body.currency.trim().toUpperCase().slice(0, 3) : null;
    const supplierPib =
      typeof body.supplierPib === 'string' ? body.supplierPib.replace(/[^0-9]/g, '') || null : null;
    const docTotals = {
      net: optNum(body, 'docTotalNet'),
      vat: optNum(body, 'docTotalVat'),
      gross: optNum(body, 'docTotalGross'),
    };
    const actor: Actor = req.user;

    const result = await tx(async (client) => {
      const { rows } = await client.query<JobRow>(
        `select id, status, files, created_by as "createdBy" from import_jobs where id = $1 for update`,
        [id]
      );
      if (!rows.length) throw new ApiError(404, 'Задание не найдено');
      if (rows[0].status !== 'parsed') {
        throw new ApiError(409, 'Задание ещё не готово или уже проведено');
      }
      const loaded = loadJobFiles(rows[0].files);
      const input: ConfirmImportInput = {
        number,
        supplier,
        docDate,
        fileName: rows[0].files[0]?.name ?? null,
        storedFile: loaded.storedFile,
        fileBuf: loaded.fileBuf,
        fileMime: loaded.fileMime,
        extraFiles: loaded.extraFiles,
        currency,
        supplierPib,
        docTotals,
        items: rawItems,
      };
      const confirmed = await confirmImport(
        input,
        actor,
        ((fn: (c: typeof client) => unknown) => fn(client)) as unknown as typeof tx
      );
      await client.query(
        `update import_jobs set status = 'posted', waybill_id = $2, updated_at = now(), finished_at = now() where id = $1`,
        [id, confirmed.waybillId]
      );
      return confirmed;
    });

    await audit(req.user, {
      action: 'post',
      entity: 'import_job',
      entityId: id,
      title: `Задание #${id} проведено · накладная #${result.waybillId}`,
      details: { waybillId: result.waybillId },
    });
    res.status(201).json(result);
  })
);
