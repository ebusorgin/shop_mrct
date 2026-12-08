/**
 * Автоопрос Google-таблицы: интервал берётся из настроек (app_settings.sheet.syncMinutes,
 * по умолчанию 10 минут; 0 — только вручную). Каждый синк сравнивает листы и пишет изменения.
 */
import * as fs from 'fs';
import { config } from '../config';
import { sheetSettings } from './settings';
import { syncGoogleSheet } from './google-sheet';

let running = false;
let lastSyncAt = 0;

async function tick(): Promise<void> {
  if (running) return;
  try {
    const settings = await sheetSettings();
    if (!(settings.syncMinutes > 0)) return;
    if (Date.now() - lastSyncAt < settings.syncMinutes * 60000) return;
    running = true;
    try {
      await syncGoogleSheet(null);
      lastSyncAt = Date.now();
    } finally {
      running = false;
    }
  } catch (e) {
    console.error('[sheet] автопроверка:', e instanceof Error ? e.message : e);
  }
}

export function startSheetWatcher(): void {
  if (!fs.existsSync(config.googleCredentials)) {
    console.warn('[sheet] автоопрос отключён: нет credentials.json');
    return;
  }
  const timer = setInterval(() => void tick(), 30000);
  timer.unref?.();
  const first = setTimeout(() => void tick(), 8000);
  first.unref?.();
  console.log('[sheet] автоопрос включён (интервал из настроек, по умолчанию 10 мин)');
}
