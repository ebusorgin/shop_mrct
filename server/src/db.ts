import { Pool, PoolClient } from 'pg';
import './config';
import { logger } from './services/logger';

/** Целое из env с проверкой: мусор в переменной не должен ломать пул. */
function envInt(name: string, def: number, min = 1): number {
  const raw = (process.env[name] ?? '').trim();
  if (!raw) return def;
  const v = Number(raw);
  return Number.isFinite(v) && v >= min ? Math.trunc(v) : def;
}

// Пул ограничен: лишние подключения к PostgreSQL только ждут в очереди,
// а не ускоряют работу. Размер подбирается через DB_POOL_MAX.
const poolMax = envInt('DB_POOL_MAX', 10);
// Предохранители против «зависших» запросов и открытых транзакций:
// без них один забытый BEGIN держит блокировки до перезапуска сервера.
const statementTimeoutMs = envInt('STATEMENT_TIMEOUT_MS', 60_000);
const idleTxTimeoutMs = envInt('IDLE_TX_TIMEOUT_MS', 120_000);

export const pool = new Pool({
  host: process.env.PGHOST ?? 'localhost',
  port: Number(process.env.PGPORT ?? 5432),
  user: process.env.PGUSER ?? 'postgres',
  password: process.env.PGPASSWORD ?? 'postgres',
  database: process.env.PGDATABASE ?? 'mixmarkt_crm',
  max: poolMax,
  // не ждать недоступную базу бесконечно: быстрый отказ -> 500 вместо зависшего запроса
  connectionTimeoutMillis: 5000,
  // 30 с простоя — соединение закрывается, лишние сессии в PostgreSQL не копятся
  idleTimeoutMillis: 30000,
  // Таймауты сессии задаём при подключении: отдельный SET конкурировал бы
  // с первым запросом приложения (предупреждение pg@8).
  options: `-c statement_timeout=${statementTimeoutMs} -c idle_in_transaction_session_timeout=${idleTxTimeoutMs}`,
});

pool.on('error', (err) => logger.error({ err }, '[pg] idle client error'));

export async function tx<T>(fn: (client: PoolClient) => Promise<T>): Promise<T> {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const result = await fn(client);
    await client.query('COMMIT');
    return result;
  } catch (e) {
    await client.query('ROLLBACK');
    throw e;
  } finally {
    client.release();
  }
}
