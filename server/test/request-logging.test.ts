/**
 * P1 наблюдаемость HTTP-слоя:
 *   - /api/health отвечает сразу и без запуска qodercli (watchdog деплоя ждёт 200);
 *   - версия CLI переехала в отдельную ручку /api/health/cli;
 *   - каждый ответ несёт x-request-id (входящий заголовок или сгенерированный);
 *   - логи запросов не пишутся в консоль теста (LOG_LEVEL=silent).
 *
 * База данных для этих проверок не нужна: маршруты health не ходят в pg.
 * QODERCLI_BIN указывает на несуществующий файл, чтобы проверка версии CLI
 * завершалась сразу (spawn -> ENOENT -> null) и тест не ждал 10 с.
 */
process.env.LOG_LEVEL = 'silent';
process.env.QODERCLI_BIN = 'no-such-qodercli-for-request-logging-test';

import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import type { Server } from 'node:http';

let server: Server;
let base = '';

before(async () => {
  const { createApp } = await import('../src/app');
  server = createApp().listen(0, '127.0.0.1');
  await once(server, 'listening');
  const addr = server.address();
  if (!addr || typeof addr === 'string') throw new Error('не удалось получить порт');
  base = `http://127.0.0.1:${addr.port}`;
});

after(async () => {
  server.close();
  await once(server, 'close');
});

test('/api/health: 200 сразу, без CLI в ответе', async () => {
  const started = Date.now();
  const res = await fetch(`${base}/api/health`);
  const elapsed = Date.now() - started;

  assert.equal(res.status, 200);
  const body = (await res.json()) as Record<string, unknown>;
  assert.deepEqual(body, { ok: true, service: 'mixmarkt-crm' });
  assert.equal('cli' in body, false);
  // раньше здесь запускался qodercli и ответ мог ждать до 10 с
  assert.ok(elapsed < 1000, `health ответил за ${elapsed} мс, ожидали < 1000 мс`);
});

test('ответ несёт непустой x-request-id', async () => {
  const res = await fetch(`${base}/api/health`);
  const id = res.headers.get('x-request-id');
  assert.ok(id && id.length > 0, 'x-request-id должен быть в заголовках ответа');
});

test('присланный x-request-id возвращается как есть', async () => {
  const res = await fetch(`${base}/api/health`, { headers: { 'x-request-id': 'test-abc' } });
  assert.equal(res.headers.get('x-request-id'), 'test-abc');
});

test('присланный x-request-id санитизируется', async () => {
  const res = await fetch(`${base}/api/health`, {
    headers: { 'x-request-id': `  <script>${'a'.repeat(200)}</script>  ` },
  });
  const id = res.headers.get('x-request-id') ?? '';
  assert.ok(id.length > 0, 'x-request-id не должен теряться');
  assert.ok(id.length <= 64, `x-request-id слишком длинный: ${id.length}`);
  assert.match(id, /^[A-Za-z0-9._:\-]+$/, `недопустимые символы в x-request-id: ${id}`);
});

test('/api/health/cli: 200 и поле cli (строка или null)', async () => {
  const res = await fetch(`${base}/api/health/cli`);
  assert.equal(res.status, 200);
  const body = (await res.json()) as { ok?: unknown; cli?: unknown };
  assert.equal(body.ok, true);
  assert.ok('cli' in body, 'в ответе должно быть поле cli');
  assert.ok(body.cli === null || typeof body.cli === 'string', `cli должен быть строкой или null: ${String(body.cli)}`);
});

test('/api/health/cli: повторный вызов отвечает из кэша', async () => {
  await fetch(`${base}/api/health/cli`);
  const started = Date.now();
  const res = await fetch(`${base}/api/health/cli`);
  const elapsed = Date.now() - started;
  assert.equal(res.status, 200);
  assert.ok(elapsed < 1000, `кэш версии CLI не сработал: ${elapsed} мс`);
});
