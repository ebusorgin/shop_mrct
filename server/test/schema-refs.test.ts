/**
 * Регрессия P0: код не должен обращаться к таблицам старой карты производства.
 * Эти таблицы удалены из init.sql и одноразовой миграцией, поэтому любой
 * запрос к ним падает в рантайме (42P01) и роняет живые маршруты.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as path from 'node:path';

const SRC = path.join(process.cwd(), 'src');
const LEGACY_REF =
  /\b(?:from|join|into|update)\s+"?prod_(?:nodes|ops|op_inputs|packagings|packaging_tare)"?\b/gi;

function walk(dir: string, out: string[] = []): string[] {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) walk(full, out);
    else if (entry.isFile() && entry.name.endsWith('.ts')) out.push(full);
  }
  return out;
}

test('в коде нет обращений к удалённым таблицам prod_*', () => {
  const offenders: string[] = [];
  for (const file of walk(SRC)) {
    const text = fs.readFileSync(file, 'utf8');
    const rel = path.relative(process.cwd(), file);
    for (const line of text.split('\n')) {
      LEGACY_REF.lastIndex = 0;
      if (LEGACY_REF.test(line)) offenders.push(`${rel}: ${line.trim()}`);
    }
  }
  assert.deepEqual(offenders, [], 'найдены ссылки на удалённые таблицы prod_*');
});
