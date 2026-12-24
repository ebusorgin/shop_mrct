/**
 * Временные правки номера/даты шапки Otpremnica для печати и PDF.
 * Проверяем разбор, применение к документам и безопасное имя файла; БД не участвует.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  applyReportOverrides,
  parseReportOverrides,
  safeReportFileName,
  type ReportDoc,
} from '../src/services/order-report';

const doc = (orderId: number, number: string, deliveryDate: string): ReportDoc => ({
  orderId,
  storeId: orderId,
  number,
  deliveryDate,
  savedAt: '',
  supplier: { name: '', address: '', pib: '', mbr: '', account: '' },
  buyer: { name: '', address: '', pib: '', mbr: '', account: '' },
  lines: [],
  net: 0,
  vat: 0,
  gross: 0,
  weightKg: 0,
  vatRate: 20,
  priceMode: 'sale',
});

test('overrides: номер и дата разбираются из JSON', () => {
  assert.deepEqual(parseReportOverrides(`{"1":{"number":"2026-999","date":"2026-12-30"}}`), {
    1: { number: '2026-999', date: '2026-12-30' },
  });
  assert.deepEqual(parseReportOverrides(''), {});
  assert.deepEqual(parseReportOverrides(undefined), {});
});

test('overrides: значения применяются только к своему заказу', () => {
  const documents = [doc(1, '2026-1', '2026-12-26'), doc(2, '2026-2', '2026-12-26')];
  applyReportOverrides(documents, parseReportOverrides(`{"1":{"number":" 2026-999 ","date":"2026-12-30"}}`));
  assert.equal(documents[0].number, '2026-999');
  assert.equal(documents[0].deliveryDate, '2026-12-30');
  assert.equal(documents[1].number, '2026-2');
  assert.equal(documents[1].deliveryDate, '2026-12-26');
});

test('overrides: некорректные данные отклоняются', () => {
  const rejects = [
    'not json',
    '[]',
    '{"x":{"number":"1"}}',
    '{"1":{"number":""}}',
    '{"1":{"number":123}}',
    '{"1":{"date":"30.12.2026"}}',
    '{"1":{"date":"2026-02-30"}}',
    '{"1":{"number":"a\\nb"}}',
  ];
  for (const raw of rejects) {
    assert.throws(() => parseReportOverrides(raw), (error: { status?: number }) => error.status === 400, raw);
  }
});

test('overrides: имя файла не содержит разделителей пути', () => {
  assert.equal(safeReportFileName('Otpremnica-2026/1:тест.pdf'), 'Otpremnica-2026_1_тест.pdf');
  assert.equal(safeReportFileName('Otpremnica-2026-1023.pdf'), 'Otpremnica-2026-1023.pdf');
});
