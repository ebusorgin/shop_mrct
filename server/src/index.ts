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
import { startExpiryWatcher } from './services/finished-expiry-notifier';
import { logger } from './services/logger';

/** Сколько ждём завершения текущих запросов при остановке (PM2/systemd дают ~30 с). */
const SHUTDOWN_TIMEOUT_MS = 10_000;

async function main(): Promise<void> {
  if (config.pilot && (process.env.LISTEN_PID !== String(process.pid) || process.env.LISTEN_FDS !== '1')) {
    throw new Error('Для стенда требуется сокет systemd');
  }
  await initDb();
  await ensureAdminUser();
  await purgeExpiredSessions();
  // отдельная база для Google-таблицы — вспомогательное хранилище:
  // без неё CRM работает, а вкладка «Синхронизация Excel» покажет ошибку
  await initSheetsDb().catch((e: unknown) => {
    if (config.pilot) throw e;
    logger.error({ err: e }, '[sheets] отдельная база недоступна');
  });
  const app = createApp();
  const server = createServer(app);
  // живой лог «что делает сервер» для офисных страниц (разбор накладной и т.п.)
  attachLogWs(server);
  // чат с Qoder: поток «мыслей», текста и инструментов вместо опроса по HTTP
  if (!config.pilot) attachQoderWs(server);
  else server.on('upgrade', (req, socket) => {
    if (req.url?.split('?')[0] !== '/api/ws/log') socket.destroy();
  });
  // фоновый «Умный приход»: вернуть прерванные задания и начать разбор из очереди
  if (config.jobs.importQueue) await startImportQueue().catch((e: unknown) => {
    logger.error({ err: e }, '[import-jobs] очередь не запущена');
  });
  // Otpremnica фиксируется в 23:59 дня доставки (настройка: app_settings.documents.issueTime)
  if (config.jobs.documents) startDocumentScheduler();
  // автоопрос Google-таблицы: история изменений и уведомления без ручного синка
  if (config.jobs.sheetWatcher) startSheetWatcher();
  // проверка сроков годности и карантина готовой продукции (уведомления офиса)
  if (config.jobs.expiry) startExpiryWatcher();

  // ------- корректная остановка (PM2 stop/restart, systemctl stop) -------
  // Идемпотентно: SIGTERM и SIGINT могут прийти подряд, повторный вызов ничего не делает.
  let shuttingDown = false;
  const shutdown = async (signal: NodeJS.Signals): Promise<void> => {
    if (shuttingDown) {
      logger.info({ signal }, 'Остановка уже идёт — повторный сигнал проигнорирован');
      return;
    }
    shuttingDown = true;
    const started = Date.now();
    logger.info({ signal }, 'Остановка сервера: новые подключения не принимаем');
    // Ждём закрытия HTTP: сервер перестаёт слушать порт и доигрывает текущие ответы.
    // Веб-сокеты и «долгие» запросы не должны держать процесс дольше таймаута.
    const closed = new Promise<void>((resolve) => {
      try {
        server.close(() => resolve());
        server.closeIdleConnections();
      } catch {
        resolve();
      }
    });
    let timer: NodeJS.Timeout | undefined;
    const timedOut = new Promise<void>((resolve) => {
      timer = setTimeout(() => {
        logger.warn('Остановка: истёк таймаут ожидания запросов, закрываем принудительно');
        resolve();
      }, SHUTDOWN_TIMEOUT_MS);
      timer.unref();
    });
    await Promise.race([closed, timedOut]);
    if (timer) clearTimeout(timer);
    // Пул закрываем последним: после него новые запросы к базе уже невозможны.
    await pool.end().catch((err: unknown) => {
      logger.error({ err }, 'Остановка: пул БД закрылся с ошибкой');
    });
    logger.info({ ms: Date.now() - started }, 'Сервер остановлен');
    process.exit(0);
  };
  process.on('SIGTERM', () => void shutdown('SIGTERM'));
  process.on('SIGINT', () => void shutdown('SIGINT'));

  if (config.pilot) {
    server.listen({ fd: 3 }, () => logger.info({ jobs: config.jobs }, 'Тестовый стенд запущен'));
    return;
  }
  server.listen(config.port, config.host, () => {
    logger.info(`MIX markt CRM API: http://${config.host}:${config.port}/api`);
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
  logger.error({ err }, `Старт не удался: ${details.join('\n') || err?.stack || String(e)}`);
  await pool.end().catch(() => undefined);
  process.exit(1);
});
