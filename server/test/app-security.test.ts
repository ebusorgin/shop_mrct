/**
 * P0-безопасность HTTP-слоя:
 *   - защитные заголовки (helmet);
 *   - тело импорта не читается без сессии (иначе 80 МБ парсятся до входа);
 *   - лимиты запросов к дорогим ручкам;
 *   - Secure у cookie сессии в production;
 *   - в шаблоне окружения нет пароля администратора по умолчанию.
 *
 * Файл запускается отдельным процессом, поэтому NODE_ENV выставляется
 * до импорта приложения.
 */
process.env.NODE_ENV = 'production';
delete process.env.COOKIE_SECURE;
delete process.env.TRUST_PROXY;
// запросы в этом файле идут пачками: логи строк на каждый ответ только зашумят прогон
process.env.LOG_LEVEL = 'silent';

import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as net from 'node:net';
import * as path from 'node:path';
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

test('ответы несут защитные заголовки', async () => {
  const res = await fetch(`${base}/api/nope`);
  assert.equal(res.status, 401);
  assert.equal(res.headers.get('x-content-type-options'), 'nosniff');
  assert.equal(res.headers.get('x-frame-options'), 'SAMEORIGIN');
  assert.equal(res.headers.get('x-powered-by'), null);
});

const cookieFor = async (secure: boolean): Promise<string> => {
  const { setSessionCookie } = await import('../src/services/auth');
  const headers: string[] = [];
  const res = { req: { secure }, append: (_name: string, value: string) => headers.push(value) };
  setSessionCookie(res as never, 'token');
  return headers[0];
};

test('cookie сессии: Secure на HTTPS и без Secure на HTTP', async () => {
  assert.match(await cookieFor(true), /;\s*Secure/);
  assert.doesNotMatch(await cookieFor(false), /;\s*Secure/);
});

test('в .env.example нет пароля администратора по умолчанию', () => {
  const example = fs.readFileSync(path.join(process.cwd(), '.env.example'), 'utf8');
  assert.doesNotMatch(example, /^AUTH_ADMIN_PASSWORD=admin\s*$/m);
});

test('без сессии тело импорта не читается: 401 до загрузки 2 МБ', async () => {
  const addr = server.address();
  if (!addr || typeof addr === 'string') throw new Error('не удалось получить порт');

  const statusLine = await new Promise<string>((resolve, reject) => {
    const sock = net.connect(addr.port, '127.0.0.1', () => {
      sock.write(
        'POST /api/import/parse HTTP/1.1\r\n' +
          `Host: 127.0.0.1:${addr.port}\r\n` +
          'Content-Type: application/json\r\n' +
          'Content-Length: 2000000\r\n' +
          'Connection: close\r\n\r\n' +
          '{"x":"'
      );
      const timer = setTimeout(() => {
        sock.destroy();
        reject(new Error('сервер ждёт тело до проверки сессии'));
      }, 1500);
      sock.once('data', (chunk: Buffer) => {
        clearTimeout(timer);
        sock.destroy();
        resolve(chunk.toString('latin1').split('\r\n')[0]);
      });
    });
    sock.on('error', () => undefined);
  });

  assert.match(statusLine, /^HTTP\/1\.1 401/);
});

test('лимит запросов к ИИ: после исчерпания — 429', async () => {
  let last = 0;
  for (let i = 0; i < 80; i++) {
    const res = await fetch(`${base}/api/ai/coefficient`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: '{}',
    });
    last = res.status;
    if (last === 429) break;
  }
  assert.equal(last, 429);
});

test('лимит запросов к импорту: после исчерпания — 429', async () => {
  let last = 0;
  for (let i = 0; i < 50; i++) {
    const res = await fetch(`${base}/api/import/jobs`);
    last = res.status;
    if (last === 429) break;
  }
  assert.equal(last, 429);
});
