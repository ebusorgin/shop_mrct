/**
 * Реквизиты производства в настройках: недостающие ключи берутся из эталона,
 * очищенные вручную поля остаются пустыми, PIB/MB — только нужной длины цифрами.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { normalizeProduction, PRODUCTION_DEFAULTS } from '../src/services/settings';

const errorText = (fn: () => unknown): string => {
  try {
    fn();
  } catch (e) {
    return e instanceof Error ? e.message : String(e);
  }
  return '';
};

test('пустое тело — эталон из кода', () => {
  const p = normalizeProduction({});
  assert.equal(p.name, PRODUCTION_DEFAULTS.name);
  assert.equal(p.pib, '114917301');
  assert.deepEqual(p.accounts, ['170-003007091300003']);
});

test('пустая строка — это «очистили», а не «нет ключа»', () => {
  const p = normalizeProduction({ siteAddress: '', phone: '  ', gln: '' });
  assert.equal(p.siteAddress, '');
  assert.equal(p.phone, '');
  assert.equal(p.gln, '');
});

test('PIB и MB нормализуются из печатного вида', () => {
  const p = normalizeProduction({ pib: '114-917 301', mb: 'MB 22090208' });
  assert.equal(p.pib, '114917301');
  assert.equal(p.mb, '22090208');
});

test('PIB не из девяти цифр — ошибка', () => {
  assert.match(errorText(() => normalizeProduction({ pib: '123' })), /PIB.*9 цифр/);
  assert.match(errorText(() => normalizeProduction({ pib: '' })), /PIB.*пустым/);
});

test('обязательные поля нельзя очистить, длинные — обрезать нельзя', () => {
  assert.match(errorText(() => normalizeProduction({ name: '' })), /Название.*пустым/);
  assert.match(errorText(() => normalizeProduction({ legalName: 'a'.repeat(200) })), /Юридическое название.*160/);
});

test('счета: пустые строки вон, пробелы сворачиваем, не больше шести', () => {
  const p = normalizeProduction({ accounts: [' 170-003007091300003 ', '', null, ...Array.from({ length: 8 }, (_, i) => `a${i}`)] });
  assert.equal(p.accounts[0], '170-003007091300003');
  assert.equal(p.accounts.length, 6);
});

test('пробелы внутри текста сворачиваются в один', () => {
  const p = normalizeProduction({ address: 'Karađorđeva   5,\n11322  Smederevo' });
  assert.equal(p.address, 'Karađorđeva 5, 11322 Smederevo');
});
