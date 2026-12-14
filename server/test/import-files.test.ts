/**
 * Общие правила приёма фото накладной: лимиты, MIME, имена. Чистые функции,
 * без HTTP и базы — сюда же добавляются новые ограничения для всех путей импорта.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { promises as fsp } from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { readUploadBatch, storeUploads, type UploadInput } from '../src/services/import-files';

const file = (name: string, mime = 'image/jpeg', bytes = 200): UploadInput => ({
  fileName: name,
  mime,
  base64: Buffer.alloc(bytes, 1).toString('base64'),
});

const is400 = (e: unknown): boolean => (e as { status?: number }).status === 400;

test('валидный файл проходит проверку', () => {
  const batch = readUploadBatch([file('list.jpg')]);
  assert.equal(batch.files.length, 1);
  assert.equal(batch.files[0].fileName, 'list.jpg');
  assert.equal(batch.files[0].buffer.length, 200);
  assert.equal(batch.totalBytes, 200);
});

test('больше 8 файлов отклоняется', () => {
  const list = Array.from({ length: 9 }, (_, i) => file(`p${i}.jpg`));
  assert.throws(() => readUploadBatch(list), is400);
});

test('неподдерживаемый тип отклоняется', () => {
  assert.throws(() => readUploadBatch([file('doc.txt', 'text/plain')]), is400);
});

test('пустой файл отклоняется', () => {
  assert.throws(() => readUploadBatch([file('empty.jpg', 'image/jpeg', 50)]), is400);
});

test('файл больше 15 МБ отклоняется', () => {
  assert.throws(() => readUploadBatch([file('big.jpg', 'image/jpeg', 15 * 1024 * 1024 + 1)]), is400);
});

test('пакет больше 24 МБ отклоняется, даже если каждый файл в норме', () => {
  assert.throws(
    () => readUploadBatch([file('a.jpg', 'image/jpeg', 13 * 1024 * 1024), file('b.jpg', 'image/jpeg', 13 * 1024 * 1024)]),
    is400
  );
});

test('сохранение: безопасные уникальные имена в указанной папке', async () => {
  const dir = await fsp.mkdtemp(path.join(os.tmpdir(), 'mix-uploads-'));
  try {
    const batch = readUploadBatch([file('../../evil name.jpg'), file('второй лист.pdf', 'application/pdf')]);
    const stored = await storeUploads(batch.files, dir);
    assert.equal(stored.length, 2);
    assert.notEqual(stored[0], stored[1]);
    for (const name of stored) {
      assert.doesNotMatch(name, /[\\/]/);
      assert.ok((await fsp.stat(path.join(dir, name))).size > 0);
    }
  } finally {
    await fsp.rm(dir, { recursive: true, force: true });
  }
});
