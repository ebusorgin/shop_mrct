/**
 * Общая проверка и сохранение фото накладной для всех путей «Умного прихода».
 * Раньше правила (лимиты, MIME, имена) были скопированы в двух маршрутах и уже
 * расходились текстом ошибок — держим одно место.
 */
import { promises as fsp } from 'node:fs';
import * as path from 'node:path';
import { ApiError } from '../http';
import { config } from '../config';

export interface UploadInput {
  fileName: string;
  mime: string;
  base64: string;
}

export interface UploadFile {
  fileName: string;
  mime: string;
  buffer: Buffer;
}

export interface UploadBatch {
  files: UploadFile[];
  totalBytes: number;
}

export const UPLOAD_LIMITS = {
  maxFiles: 8,
  maxFileBytes: 15 * 1024 * 1024,
  maxTotalBytes: 24 * 1024 * 1024,
} as const;

const MIME_RE = /^image\/(png|jpeg|jpg|webp|gif)$|^application\/pdf$/;

export function readUploadBatch(list: UploadInput[]): UploadBatch {
  if (!Array.isArray(list) || list.length === 0) {
    throw new ApiError(400, 'Нужен хотя бы один файл накладной');
  }
  if (list.length > UPLOAD_LIMITS.maxFiles) {
    throw new ApiError(400, 'Не больше 8 фото на одну накладную');
  }

  const files: UploadFile[] = [];
  let totalBytes = 0;
  for (const item of list) {
    if (!MIME_RE.test(item.mime)) {
      throw new ApiError(400, 'Поддерживаются png/jpg/webp/gif и pdf');
    }
    const buffer = Buffer.from(item.base64, 'base64');
    if (buffer.length < 100) {
      throw new ApiError(400, `Файл «${item.fileName}» пустой`);
    }
    if (buffer.length > UPLOAD_LIMITS.maxFileBytes) {
      throw new ApiError(400, `Файл «${item.fileName}» больше 15 МБ`);
    }
    totalBytes += buffer.length;
    files.push({
      fileName: item.fileName.slice(0, 200) || 'фото',
      mime: item.mime,
      buffer,
    });
  }

  if (totalBytes > UPLOAD_LIMITS.maxTotalBytes) {
    throw new ApiError(400, 'Пакет фото больше 24 МБ — уменьшите количество или размер листов');
  }
  return { files, totalBytes };
}

/** Имя на диске: безопасные символы, уникальный префикс, не длиннее 40 символов хвоста. */
export function storedName(fileName: string): string {
  const safe = fileName.replace(/[^A-Za-z0-9._-]+/g, '_').slice(-40) || 'doc';
  return `${Date.now()}_${Math.random().toString(36).slice(2, 8)}_${safe}`;
}

/** Сохраняет листы на диск (асинхронно, не блокируя event loop) и возвращает имена файлов. */
export async function storeUploads(files: UploadFile[], dir: string = config.uploadsDir): Promise<string[]> {
  await fsp.mkdir(dir, { recursive: true });
  const stored: string[] = [];
  for (const file of files) {
    const name = storedName(file.fileName);
    await fsp.writeFile(path.join(dir, name), file.buffer);
    stored.push(name);
  }
  return stored;
}
