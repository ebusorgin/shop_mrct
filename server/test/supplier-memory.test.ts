/**
 * Словарь поставщика: повторная строка не должна снова просить «проверьте»,
 * но изменившаяся фасовка обязана снять доверие.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  decideMemoryTrust,
  memoryPack,
  samePack,
  type SupplierMemoryEntry,
} from '../src/services/supplier-memory';

const entry = (patch: Partial<SupplierMemoryEntry> = {}): SupplierMemoryEntry => ({
  alias: 'margarin 250g dijamant 20 1',
  aliasRaw: 'Margarin 250g DIJAMANT 20/1',
  supplierCode: 'me0034',
  productId: 42,
  name: 'маргарин',
  unitCode: 'г',
  docUnit: 'kom',
  countAs: 'contents',
  packQty: 250,
  packUnit: 'г',
  baseUnit: 'г',
  vatRate: 20,
  postedCount: 1,
  ...patch,
});

test('запомненная фасовка содержимого — 250 г', () => {
  assert.deepEqual(memoryPack(entry()), { code: 'г', per: 250 });
});

test('штучная строка фасовку не множит', () => {
  assert.equal(memoryPack(entry({ countAs: 'pieces' })), null);
});

test('одинаковая фасовка с допуском на округление', () => {
  assert.equal(samePack({ code: 'г', per: 250 }, { code: 'г', per: 250.0004 }), true);
  assert.equal(samePack({ code: 'г', per: 250 }, { code: 'г', per: 500 }), false);
  assert.equal(samePack({ code: 'г', per: 250 }, { code: 'мл', per: 250 }), false);
});

test('весовая строка доверяется без пересчёта', () => {
  const v = decideMemoryTrust(entry(), null, true);
  assert.equal(v.trusted, true);
  assert.equal(v.applyMemory, false);
  assert.equal(v.mismatch, null);
});

test('та же фасовка — подставляем память и не проверяем', () => {
  const v = decideMemoryTrust(entry(), { code: 'г', per: 250 }, false);
  assert.equal(v.trusted, true);
  assert.equal(v.applyMemory, true);
  assert.equal(v.mismatch, null);
});

test('модель не назвала фасовку — берём запомненную', () => {
  const v = decideMemoryTrust(entry(), null, false);
  assert.equal(v.trusted, true);
  assert.equal(v.applyMemory, true);
});

test('фасовка другая — доверия нет, показываем разницу', () => {
  const v = decideMemoryTrust(entry(), { code: 'г', per: 500 }, false);
  assert.equal(v.trusted, false);
  assert.equal(v.applyMemory, false);
  assert.deepEqual(v.mismatch, {
    remembered: { code: 'г', per: 250 },
    printed: { code: 'г', per: 500 },
  });
});

test('в памяти нет интерпретации, а модель предлагает пересчёт — проверяем', () => {
  const v = decideMemoryTrust(entry({ countAs: null, packQty: null, packUnit: null, baseUnit: null }), { code: 'шт', per: 1 }, false);
  assert.equal(v.trusted, false);
  assert.equal(v.applyMemory, false);
});

test('в памяти нет интерпретации и пересчитывать нечего — доверяем', () => {
  const v = decideMemoryTrust(entry({ countAs: null, packQty: null, packUnit: null, baseUnit: null }), null, false);
  assert.equal(v.trusted, true);
  assert.equal(v.applyMemory, false);
});

test('размерность документа не совпала с товаром — проверяем', () => {
  const v = decideMemoryTrust(entry(), null, true, false);
  assert.equal(v.trusted, false);
  assert.equal(v.applyMemory, false);
});
