import assert from 'node:assert/strict';
import { test } from 'node:test';
import { cliModelArgs, isCliOutage } from '../src/services/qoder-cli';

test('без QODER_MODEL модель не передаём — CLI сам решает', () => {
  assert.deepEqual(cliModelArgs(''), []);
});

test('явная модель уходит в аргументы -m', () => {
  assert.deepEqual(cliModelArgs('Efficient'), ['-m', 'Efficient']);
  assert.deepEqual(cliModelArgs('  Efficient  '), ['-m', 'Efficient']);
});

test('отказ провайдера по алиасу — это системный сбой', () => {
  assert.equal(isCliOutage('main model "auto" is unavailable.'), true);
  assert.equal(isCliOutage('Qoder CLI завершился с ошибкой: ... "errors":["main model \\"auto\\" is unavailable."]'), true);
  assert.equal(isCliOutage('The model service rejected this request. Please check the request and try again.'), true);
  assert.equal(isCliOutage('Error in upstream response'), true);
  assert.equal(isCliOutage('Не удалось запустить сервис ИИ: spawn ... ENOENT'), true);
  assert.equal(isCliOutage('fetch failed'), true);
  assert.equal(isCliOutage('Qoder CLI не вернул JSON с накладной. Ответ CLI: {"items": []}'), false);
  assert.equal(isCliOutage('В задании нет файлов'), false);
});
