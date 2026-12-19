// Однократная приёмка на свежем примере. Оставляет в журнале отменённую накладную.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { parseEnv } from 'node:util';

const base = 'https://test.mix.severomorets.com/api';
const passwords = parseEnv(readFileSync(process.argv[2], 'utf8'));
const sessions = [];
async function request(path, cookie = '', method = 'GET', body, expected = 200) {
  const res = await fetch(base + path, {
    method, redirect: 'error', signal: AbortSignal.timeout(10000),
    headers: { cookie, 'content-type': 'application/json' },
    body: body && JSON.stringify(body),
  });
  assert.equal(res.status, expected, `${method} ${path} → ${res.status}, ожидалось ${expected}`);
  return res;
}
const get = async (...args) => (await request(...args)).json();
async function login(role) {
  const password = passwords['PILOT_' + role.toUpperCase() + '_PASSWORD'];
  assert.ok(password);
  const res = await request('/auth/login', '', 'POST', { login: 'pilot-' + role, password });
  const header = res.headers.getSetCookie().find(s => s.startsWith('__Host-mixpilot_session='));
  assert.ok(header && header.includes('Secure') && header.includes('HttpOnly'));
  const cookie = header.split(';')[0];
  sessions.push(cookie);
  return cookie;
}

const health = await get('/health');
assert.equal(health.environment, 'pilot');
console.log('Версия', health.build);
try {
  await request('/stock', 'mix_session=old', 'GET', null, 401);
  const admin = await login('admin');
  const office = await login('office');
  for (const [role, id] of [['north', 901], ['south', 902]]) {
    const store = await login(role);
    assert.equal((await get('/store?storeId=999', store)).id, id);
    assert.equal((await get('/store/order-catalog', store)).length, 2);
    await request('/stock', store, 'GET', null, 403);
    await request('/waybills/1/file', store, 'GET', null, 403);
  }
  await request('/settings', office, 'GET', null, 403);
  await request('/waybills/1/file', '', 'GET', null, 401);
  const file = await request('/waybills/1/file', office);
  assert.equal(Buffer.from(await file.arrayBuffer()).subarray(0, 4).toString(), '%PDF');
  for (const path of ['/settings/google-sheet/sync', '/settings/gpt/test', '/ai', '/qoder', '/push', '/import/jobs', '/import/parse-cli']) {
    await request(path, admin, 'POST', {}, 403);
  }
  console.log('Проверены 4 роли, PDF, отключение интеграций');
  const { id, gPerPcs } = (await get('/products', office)).find(p => p.name === 'Капуста');
  assert.equal(gPerPcs, 500);
  const unitId = (await get('/meta/units', office)).find(u => u.code === 'шт').id;
  const balance = async () => (await get('/stock', office)).find(p => p.productId === id);
  const before = await balance();
  const items = ['TEST-A', 'TEST-B'].map(supplierBatch => ({ supplierBatch, productId: id, unitId, qty: 1, price: 40 }));
  const doc = { number: 'P0-' + Date.now(), items, supplier: 'Учебная ферма' };
  const posted = await get('/waybills', office, 'POST', doc, 201);
  const path = '/waybills/' + posted.id;
  try {
    await request('/waybills', office, 'POST', doc, 409);
    const receipt = await get(path, office);
    assert.deepEqual(receipt.items.map(i => i.stockQty), [500, 500]);
    assert.equal(new Set(receipt.items.map(i => i.lots[0].id)).size, 2);
    assert.equal((await balance()).qty, before.qty + 1000);
    await request('/products/' + id, office, 'PATCH', { gPerPcs: 600 });
    await request(path + '/reverse', admin, 'POST', { reason: 'Завершение учебной проверки' });
    assert.deepEqual(await balance(), before);
    await request(path + '/reverse', admin, 'POST', { reason: 'Завершение учебной проверки' }, 409);
    const reversed = await get(path, office);
    assert.ok(reversed.items.every(i => i.lots[0].status === 'reversed' && i.lots[0].qtyLeft === 0));
    console.log(doc.number, 'две партии, +1000 г, сторно после 500 → 600, остаток и стоимость восстановлены');
  } finally {
    await request('/products/' + id, office, 'PATCH', { gPerPcs });
    if ((await get(path, office)).status === 'posted') await request(path + '/reverse', admin, 'POST', { reason: 'Завершение учебной проверки' });
  }
} finally {
  await Promise.all(sessions.map(cookie => request('/auth/logout', cookie, 'POST', {})));
}
