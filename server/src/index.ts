import { createServer } from 'http';
import { createApp } from './app';
import { config } from './config';
import { initDb } from './init-db';
import { initSheetsDb } from './db-sheets';
import { pool } from './db';
import { ensureAdminUser, purgeExpiredSessions } from './services/auth';
import { attachLogWs } from './services/ws-log';
import { attachQoderWs } from './services/ws-qoder';
import { startImportQueue } from './services/import-queue';
import { startDocumentScheduler } from './services/document-scheduler';
import { startSheetWatcher } from './services/sheet-watcher';

async function main(): Promise<void> {
  await initDb();
  await ensureAdminUser();
  await purgeExpiredSessions();
  // отдельная база для Google-таблицы — вспомогательное хранилище:
  // без неё CRM работает, а вкладка «Синхронизация Excel» покажет ошибку
  await initSheetsDb().catch((e: unknown) => {
    console.error('[sheets] отдельная база недоступна:', e instanceof Error ? e.message : e);
  });
  const app = createApp();
  const server = createServer(app);
  // живой лог «что делает сервер» для офисных страниц (разбор накладной и т.п.)
  attachLogWs(server);
  // чат с Qoder: поток «мыслей», текста и инструментов вместо опроса по HTTP
  attachQoderWs(server);
  // фоновый «Умный приход»: вернуть прерванные задания и начать разбор из очереди
  await startImportQueue().catch((e: unknown) => {
    console.error('[import-jobs] очередь не запущена:', e instanceof Error ? e.message : e);
  });
  // Otpremnica фиксируется в 23:59 дня доставки (настройка: app_settings.documents.issueTime)
  startDocumentScheduler();
  // автоопрос Google-таблицы: история изменений и уведомления без ручного синка
  startSheetWatcher();
  server.listen(config.port, config.host, () => {
    console.log(`MIX markt CRM API: http://${config.host}:${config.port}/api`);
  });
}

main().catch(async (e: unknown) => {
  // у сетевых ошибок Node (ECONNREFUSED/ENOTFOUND) message может быть пустым —
  // тогда печатаем stack, name, code и вложенные AggregateError.errors
  const err = e as { message?: string; stack?: string; name?: string; code?: string; errors?: unknown[] } | null;
  const details: string[] = [];
  if (err?.message) details.push(err.message);
  if (err?.code) details.push(`code=${err.code}`);
  if (err?.name && err.name !== 'Error') details.push(`name=${err.name}`);
  if (Array.isArray(err?.errors)) {
    for (const sub of err.errors as Array<{ message?: string; code?: string }>) {
      details.push(`  ↳ ${sub?.code ?? ''} ${sub?.message ?? ''}`.trimEnd());
    }
  }
  console.error('Старт не удался:', details.join('\n') || err?.stack || String(e));
  await pool.end().catch(() => undefined);
  process.exit(1);
});
