/**
 * Unit-тесты реестра миграций (src/init-db.ts: applyMigrations).
 *
 * База не нужна: клиент подменяется фейком, который ведёт журнал запросов и
 * имитирует таблицу schema_migrations в памяти. Файлы миграций пишутся во
 * временный каталог.
 *
 * Зачем: init.sql больше не должен содержать разрушительный DDL при каждом
 * старте; изменения схемы идут файлами с контрольной суммой.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { createHash } from 'node:crypto';
import { applyMigrations } from '../src/init-db';

type QueryCall = { sql: string; params?: unknown[] };

/** sha256 так же, как считает applyMigrations. */
function sha256(text: string): string {
  return createHash('sha256').update(text).digest('hex');
}

/**
 * Фейковый pg-клиент: помнит «применённые» миграции, порядок запросов и
 * подброшенные ошибки. Любой SQL, не похожий на служебный, считается телом
 * миграции и попадает в executed.
 */
class FakeClient {
  readonly ledger = new Map<string, string>();
  readonly calls: QueryCall[] = [];
  /** Тела выполненных миграций в порядке вызова. */
  readonly executed: string[] = [];
  /** Подстрока, на которой клиент должен упасть (имитация ошибки SQL). */
  failOn?: string;

  async query(sql: string, params?: unknown[]): Promise<{ rows: any[] }> {
    this.calls.push({ sql, params });
    const text = sql.trim();

    if (/^select\s+checksum\s+from\s+schema_migrations/i.test(text)) {
      const checksum = this.ledger.get(String(params?.[0]));
      return { rows: checksum ? [{ checksum }] : [] };
    }
    if (/^insert\s+into\s+schema_migrations/i.test(text)) {
      this.ledger.set(String(params?.[0]), String(params?.[1]));
      return { rows: [] };
    }
    if (/^(begin|commit|rollback)$/i.test(text)) return { rows: [] };
    if (/^select\s+pg_advisory_(?:un)?lock/i.test(text)) return { rows: [{ pg_advisory_lock: null }] };

    // всё остальное — тело файла миграции
    this.executed.push(text);
    if (this.failOn && text.includes(this.failOn)) throw new Error(`boom: ${this.failOn}`);
    return { rows: [] };
  }

  /** Запросы BEGIN/COMMIT/ROLLBACK в порядке вызова. */
  get txLog(): string[] {
    return this.calls
      .map((c) => c.sql.trim())
      .filter((s) => /^(begin|commit|rollback)$/i.test(s))
      .map((s) => s.toUpperCase());
  }
}

const tmpDirs: string[] = [];

function makeMigrationsDir(files: Record<string, string>): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mixmarkt-mig-'));
  tmpDirs.push(dir);
  for (const [name, body] of Object.entries(files)) {
    fs.writeFileSync(path.join(dir, name), body, 'utf8');
  }
  return dir;
}

test.after(() => {
  for (const dir of tmpDirs) fs.rmSync(dir, { recursive: true, force: true });
});

test('применяет новую миграцию один раз и записывает контрольную сумму', async () => {
  const body = '-- 0001\ncreate table if not exists demo (id int);\n';
  const dir = makeMigrationsDir({ '0001-demo.sql': body });
  const client = new FakeClient();

  const result = await applyMigrations(client, dir);

  assert.deepEqual(result.applied, ['0001-demo.sql']);
  assert.deepEqual(result.skipped, []);
  assert.deepEqual(client.executed, [body.trim()]);
  assert.equal(client.ledger.get('0001-demo.sql'), sha256(body));
  assert.deepEqual(client.txLog, ['BEGIN', 'COMMIT']);
});

test('повторный запуск пропускает применённые файлы (без дублей)', async () => {
  const body = 'create table if not exists demo (id int);';
  const dir = makeMigrationsDir({ '0001-demo.sql': body });
  const client = new FakeClient();

  await applyMigrations(client, dir);
  const second = await applyMigrations(client, dir);

  assert.deepEqual(second.applied, []);
  assert.deepEqual(second.skipped, ['0001-demo.sql']);
  assert.equal(client.executed.length, 1, 'тело миграции не должно выполняться дважды');
  assert.equal(client.txLog.filter((s) => s === 'BEGIN').length, 1);
  assert.equal(client.ledger.size, 1);
});

test('изменённая контрольная сумма — ошибка с именем файла, файл не выполняется', async () => {
  const dir = makeMigrationsDir({ '0001-demo.sql': 'create table demo_old (id int);' });
  const client = new FakeClient();
  await applyMigrations(client, dir);

  fs.writeFileSync(path.join(dir, '0001-demo.sql'), 'create table demo_new (id int);', 'utf8');
  const executedBefore = client.executed.length;

  await assert.rejects(
    () => applyMigrations(client, dir),
    (err: any) => {
      assert.match(String(err?.message), /0001-demo\.sql/, 'ошибка должна называть файл');
      return true;
    },
  );
  assert.equal(client.executed.length, executedBefore, 'изменённый файл не должен выполняться');
});

test('файлы выполняются в порядке имён', async () => {
  const dir = makeMigrationsDir({
    '0010-third.sql': 'select 10;',
    '0002-second.sql': 'select 2;',
    '0001-first.sql': 'select 1;',
  });
  const client = new FakeClient();

  const result = await applyMigrations(client, dir);

  assert.deepEqual(result.applied, ['0001-first.sql', '0002-second.sql', '0010-third.sql']);
  assert.deepEqual(client.executed, ['select 1;', 'select 2;', 'select 10;']);
});

test('не .sql файлы игнорируются', async () => {
  const dir = makeMigrationsDir({ '0001-a.sql': 'select 1;', 'README.md': '# not a migration' });
  const client = new FakeClient();

  const result = await applyMigrations(client, dir);

  assert.deepEqual(result.applied, ['0001-a.sql']);
  assert.equal(client.executed.length, 1);
});

test('ошибка в миграции: ROLLBACK, запись в реестр не создаётся, ошибка называет файл', async () => {
  const dir = makeMigrationsDir({ '0001-broken.sql': 'this is not sql;' });
  const client = new FakeClient();
  client.failOn = 'not sql';

  await assert.rejects(
    () => applyMigrations(client, dir),
    (err: any) => {
      assert.match(String(err?.message), /0001-broken\.sql/);
      return true;
    },
  );

  assert.equal(client.ledger.has('0001-broken.sql'), false);
  assert.deepEqual(client.txLog, ['BEGIN', 'ROLLBACK']);
});

test('на время прогона берётся и снимается advisory lock', async () => {
  const dir = makeMigrationsDir({ '0001-a.sql': 'select 1;' });
  const client = new FakeClient();

  await applyMigrations(client, dir);

  const lockIdx = client.calls.findIndex((c) => /pg_advisory_lock/i.test(c.sql));
  const unlockIdx = client.calls.findIndex((c) => /pg_advisory_unlock/i.test(c.sql));
  assert.ok(lockIdx >= 0, 'advisory lock должен браться');
  assert.ok(unlockIdx > lockIdx, 'advisory lock должен сниматься после прогона');
  assert.equal(unlockIdx, client.calls.length - 1, 'unlock — последний запрос');
});

test('ошибка в файле не мешает снятию advisory lock', async () => {
  const dir = makeMigrationsDir({ '0001-broken.sql': 'broken body;' });
  const client = new FakeClient();
  client.failOn = 'broken body';

  await assert.rejects(() => applyMigrations(client, dir));

  assert.ok(client.calls.some((c) => /pg_advisory_unlock/i.test(c.sql)), 'lock должен сниматься и при ошибке');
});

/**
 * Регрессия: разрушительный DDL не должен возвращаться в init.sql,
 * иначе каждый старт сервиса удаляет данные.
 */
test('init.sql не содержит разрушительного DDL', () => {
  const initSql = fs.readFileSync(path.join(process.cwd(), 'sql', 'init.sql'), 'utf8');
  const normalized = initSql.toLowerCase().replace(/\s+/g, ' ');

  assert.equal(
    /drop table if exists schema_migrations/.test(normalized),
    false,
    'init.sql не должен удалять реестр миграций',
  );
  assert.equal(
    /drop table if exists product_packagings cascade/.test(normalized),
    false,
    'init.sql не должен удалять legacy-таблицы',
  );
  assert.equal(
    /drop table if exists (orders|order_changes|order_tabs|order_categories|writeoff_runs)\b/.test(normalized),
    false,
    'init.sql не должен удалять legacy-таблицы заказов',
  );
  assert.equal(
    /alter table if exists store_order_items drop column if exists legacy_packaging_id/.test(normalized),
    false,
    'init.sql не должен удалять legacy-колонки',
  );
  assert.match(
    normalized.replace(/\s+/g, ''),
    /createtableifnotexistsschema_migrations\(nametextprimarykey,checksumtextnotnull,applied_attimestamptznotnulldefaultnow\(\)\)/,
    'реестр schema_migrations должен создаваться в init.sql',
  );
});

test('0001-legacy-cleanup.sql содержит перенесённый разрушительный DDL', () => {
  const cleanup = fs.readFileSync(
    path.join(process.cwd(), 'sql', 'migrations', '0001-legacy-cleanup.sql'),
    'utf8',
  ).toLowerCase().replace(/\s+/g, ' ');

  for (const stmt of [
    'drop table if exists order_changes cascade',
    'drop table if exists orders cascade',
    'drop table if exists order_tabs cascade',
    'drop table if exists order_categories cascade',
    'drop table if exists writeoff_runs cascade',
    'drop function if exists orders_audit_fn() cascade',
    'drop table if exists production_batch_items cascade',
    'drop table if exists production_batches cascade',
    'drop table if exists product_packagings cascade',
    'drop table if exists tech_card_items cascade',
    'drop table if exists tech_cards cascade',
    'drop table if exists semi_inputs cascade',
    'drop table if exists semi_products cascade',
    'alter table if exists store_order_items drop column if exists legacy_packaging_id',
  ]) {
    assert.ok(cleanup.includes(stmt), `в 0001-legacy-cleanup.sql нет идемпотентной формы: ${stmt}`);
  }
  assert.equal(
    /drop table if exists schema_migrations/.test(cleanup),
    false,
    'реестр миграций нельзя удалять в миграции',
  );
});
