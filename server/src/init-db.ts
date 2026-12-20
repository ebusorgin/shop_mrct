import * as fs from 'fs';
import * as path from 'path';
import { createHash } from 'crypto';
import { PoolClient } from 'pg';
import { pool } from './db';
import { config } from './config';

/**
 * Минимальный интерфейс клиента Postgres, нужный реестру миграций.
 * Достаточно pg-клиента (PoolClient) или фейка в тестах.
 */
export interface MigrationClient {
  query(text: string, params?: unknown[]): Promise<{ rows: any[] }>;
}

/** Ключ advisory lock: одновременно миграции выполняет только один процесс. */
const MIGRATION_LOCK_KEY = 'mixmarkt:migrations';

export interface MigrationsResult {
  /** Файлы, применённые в этом прогоне (в порядке выполнения). */
  applied: string[];
  /** Файлы, уже применённые ранее с той же контрольной суммой. */
  skipped: string[];
}

function sha256(text: string): string {
  return createHash('sha256').update(text).digest('hex');
}

/** Файлы миграций (*.sql) в порядке имён: 0001-…, 0002-… */
function listMigrationFiles(dir: string): string[] {
  if (!fs.existsSync(dir)) {
    throw new Error(`[init] каталог миграций не найден: ${dir}`);
  }
  return fs
    .readdirSync(dir, { withFileTypes: true })
    .filter((e) => e.isFile() && e.name.toLowerCase().endsWith('.sql'))
    .map((e) => e.name)
    .sort();
}

/**
 * Применяет неприменённые файлы миграций из каталога dir.
 *
 * Каждый файл выполняется в собственной транзакции, затем имя и sha256
 * содержимого пишутся в schema_migrations. Изменение уже применённого файла —
 * ошибка (файл не выполняется): правьте схему новым файлом.
 *
 * На время прогона берётся advisory lock, чтобы параллельные старты
 * (pm2 cluster, несколько инстансов) не применили один файл дважды.
 */
export async function applyMigrations(client: MigrationClient, dir: string): Promise<MigrationsResult> {
  const files = listMigrationFiles(dir);
  const applied: string[] = [];
  const skipped: string[] = [];

  await client.query('select pg_advisory_lock(hashtext($1))', [MIGRATION_LOCK_KEY]);
  try {
    for (const file of files) {
      const body = fs.readFileSync(path.join(dir, file), 'utf8');
      const checksum = sha256(body);

      const existing = await client.query('select checksum from schema_migrations where name = $1', [file]);
      const row = existing.rows[0];
      if (row) {
        if (String(row.checksum) !== checksum) {
          throw new Error(
            `[init] миграция ${file} изменена после применения ` +
              `(в реестре sha256 ${String(row.checksum).slice(0, 12)}…, в файле ${checksum.slice(0, 12)}…). ` +
              'Правьте схему новым файлом миграции, а не существующим.',
          );
        }
        skipped.push(file);
        continue;
      }

      await client.query('BEGIN');
      try {
        await client.query(body);
        await client.query('insert into schema_migrations (name, checksum) values ($1, $2)', [file, checksum]);
        await client.query('COMMIT');
      } catch (e) {
        try {
          await client.query('ROLLBACK');
        } catch {
          /* клиент мог уже потерять соединение — исходная ошибка важнее */
        }
        const reason = e instanceof Error ? e.message : String(e);
        throw new Error(`[init] миграция ${file} не применена, изменения откатаны: ${reason}`);
      }

      applied.push(file);
      console.log(`[init] миграция применена: ${file}`);
    }
  } finally {
    await client.query('select pg_advisory_unlock(hashtext($1))', [MIGRATION_LOCK_KEY]);
  }

  return { applied, skipped };
}

/**
 * Инициализирует схему: сначала единственный sql/init.sql (идемпотентный),
 * затем накопленные sql/migrations/*.sql по реестру schema_migrations.
 * Любая ошибка пробрасывается — сервис не стартует с полусхемой.
 */
export async function initDb(): Promise<void> {
  const client = await pool.connect();
  try {
    // Служебная сессия: DDL и бэкфиллы не должны прерываться statement_timeout пула.
    // Соединение в конце уничтожается (release(true)), чтобы снятые таймауты
    // не вернулись в пул к обычным запросам.
    await client.query('SET statement_timeout = 0');
    await client.query('SET idle_in_transaction_session_timeout = 0');
    const sql = fs.readFileSync(config.sqlFile, 'utf8');
    try {
      await client.query('BEGIN');
      await client.query(sql);
      if (!config.pilot) {
        await client.query(fs.readFileSync(path.join(path.dirname(config.sqlFile), 'legacy-data.sql'), 'utf8'));
      }
      await client.query('COMMIT');
    } catch (e) {
      await client.query('ROLLBACK').catch(() => undefined);
      console.error('[init] ошибка инициализации БД:', e);
      throw e;
    }

    try {
      await applyMigrations(client, config.migrationsDir);
    } catch (e) {
      console.error('[init] ошибка применения миграций:', e);
      throw e;
    }
  } finally {
    client.release(true);
  }
}

if (require.main === module) {
  initDb()
    .then(() => process.exit(0))
    .catch(() => process.exit(1));
}
