// Проверка существующего тестового клона. Меняются только тестовые сессии и журнал входов.
// node deploy/pilot/check-accounting.mjs <initial.env> <ожидаемая сборка>
import assert from 'node:assert/strict';
import { parseEnv } from 'node:util';
import { readFileSync } from 'node:fs';

const base = 'https://test.mix.severomorets.com/api';
const sessions = [];
const expectedBuild = process.argv[3];
assert.match(expectedBuild, /^[0-9a-f]{16}$/);
async function request(path, cookie = '', body, status = 200) {
  const r = await fetch(base + path, {
    method: body ? 'POST' : 'GET', redirect: 'error', signal: AbortSignal.timeout(30000),
    headers: { cookie, 'content-type': 'application/json' }, body: body ? JSON.stringify(body) : undefined,
  });
  assert.equal(r.status, status, path.split('?')[0] + ' HTTP ' + r.status);
  return r;
}

const health = await (await request('/health')).json();
assert.equal(health.environment, 'pilot');
assert.equal(health.build, expectedBuild);
const passwords = parseEnv(readFileSync(process.argv[2], 'utf8'));
async function login(role) {
  const password = passwords['PILOT_' + role.toUpperCase() + '_PASSWORD'];
  assert.ok(password);
  const res = await request('/auth/login', '', { login: 'pilot-' + role, password });
  const header = res.headers.getSetCookie().find(s => s.startsWith('__Host-mixpilot_session='));
  assert.ok(header && header.includes('Secure') && header.includes('HttpOnly'));
  const cookie = header.split(';')[0];
  sessions.push(cookie);
  return cookie;
}

try {
  const office = await login('office');
  const stock = await (await request('/stock', office)).json();
  assert.ok(stock.length && stock.every(s => typeof s.uncovered === 'number'));
  console.log('Остатков', stock.length, 'для сверки', stock.filter(s => s.uncovered !== 0).length);
  const dashboard = await (await request('/dashboard?expiryLimit=1', office)).json();
  assert.ok(dashboard.nearExpiry.length <= 1);
  assert.equal(dashboard.expiry.uncovered, stock.filter(s => s.uncovered !== 0).length);
  assert.ok(['soon','unknown','expired','held','unknownCost'].every(k=>Number.isInteger(dashboard.expiry[k])));
  const shelf = await (await request('/stock/near-expiry?limit=500',office)).json();
  assert.equal(shelf.length,Math.min(500,dashboard.expiry.expired+dashboard.expiry.soon+dashboard.expiry.unknown));
  const sample = stock.find(s=>s.hasLots) ?? stock.find(s=>s.uncovered) ?? stock[0];
  const lots = await (await request('/stock/lots?productId='+sample.productId,office)).json();
  assert.ok(Array.isArray(lots) && lots.every(l => Array.isArray(l.acts)));
  const lotId = lots[0]?.id ?? 1;
  const movements = await (await request('/stock/movements?lotId='+lotId,office)).json();
  assert.ok(Array.isArray(movements) && movements.every(m=>m.lotId===lotId));
  console.log('Сверены панель, сроки, карточка и фильтр движений по партии');
  const archive = await (await request('/orders/archive', office)).json();
  const order = archive.orders.find(o => o.deliveryDate < archive.today && o.issued && o.storeId === 103);
  assert.ok(order);
  const date = order.deliveryDate;
  const query = '?date=' + date + '&storeId=' + order.storeId;
  const { documents } = await (await request('/orders/report' + query, office)).json();
  assert.equal(documents.length, 1);
  const doc = documents[0];
  assert.ok(doc.issuedAt);
  assert.equal(doc.lines.length, order.positions);
  assert.equal(doc.net, order.total);
  console.log('Архив и документ совпадают, заказов', archive.orders.length);
  const pdf = await request('/orders/report/pdf' + query, office);
  assert.equal(Buffer.from(await pdf.arrayBuffer()).subarray(0, 4).toString(), '%PDF');
  const period = '?from=' + date + '&to=' + date + '&storeId=' + order.storeId;
  await request('/reports/sales' + period, office);
  const chart = await (await request('/reports/charts'+period,office)).json();
  assert.ok(chart.stock.aging.buckets.some(b => b.label === 'Не сверено'));
  const chartFile = await request('/reports/charts-export'+period,office);
  assert.equal(Buffer.from(await chartFile.arrayBuffer()).subarray(0,2).toString(),'PK');
  const xlsx = await request('/reports/monthly-export' + period, office);
  assert.equal(Buffer.from(await xlsx.arrayBuffer()).subarray(0, 2).toString(), 'PK');
  console.log('PDF, отчёт и Excel доступны');
  const preview = await (await request('/orders/delivery-writeoff/preview' + query, office)).json();
  assert.ok(preview.lines.length);
  assert.ok(preview.lines.every(l=>typeof l.available==='number' && Array.isArray(l.takes) && l.blocked));
  assert.ok(preview.lines.every(l=>!l.enough || (!l.uncovered && l.available>=l.qty)));
  console.log('Предварительный расчёт, строк', preview.lines.length, 'блокировок', preview.shortages);
  await request('/orders/history/conflicts', office, undefined, 403);
  const admin = await login('admin');
  const queue = await (await request('/orders/history/conflicts', admin)).json();
  const { comparison } = await (await request('/orders/history', admin, { date })).json();
  assert.ok(Array.isArray(queue) && Array.isArray(comparison.changes));
  assert.equal(comparison.applied, 0);
  console.log('Сравнение сохранённого листа без применения, изменений', comparison.changes.length);
  for (const [role,id] of [['north',103],['south',104]]) {
    const store = await login(role);
    const own = await (await request('/store/orders/archive', store)).json();
    assert.ok(own.orders.length && own.orders.every(o => o.storeId === id));
    assert.ok(own.orders.every(o => o.items.every(i => !('cost' in i || 'costPrice' in i))));
    await request('/stock', store, undefined, 403);
    await request('/stock/lots?productId='+sample.productId,store,undefined,403);
  }
  console.log('Проверено разделение доступа двух магазинов, офиса и администратора');
} finally {
  await Promise.all(sessions.map(cookie => request('/auth/logout', cookie, {})));
}
