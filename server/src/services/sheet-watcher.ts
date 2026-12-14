/**
 * Автоопрос Google-таблицы: интервал берётся из настроек (app_settings.sheet.syncMinutes,
 * по умолчанию 10 минут; 0 — только вручную). Каждый синк сравнивает листы, пишет изменения
 * и раскладывает изменившиеся дни в заказы магазинов — как кнопка «Синхронизировать историю».
 */
import * as fs from 'fs';
import { config } from '../config';
import { sheetSettings } from './settings';
import { syncGoogleSheet } from './google-sheet';
import { importOrderHistory } from './order-history';
import { audit } from './audit';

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
      const result = await syncGoogleSheet(null);
      // Интервал отсчитываем от скачивания: сбой импорта не должен заставлять
      // опрашивать Google каждые полминуты заново.
      lastSyncAt = Date.now();
      if (result.changed > 0) await importChangedOrders(result.changed, result.changedDates);
    } finally {
      running = false;
    }
  } catch (e) {
    console.error('[sheet] автопроверка:', e instanceof Error ? e.message : e);
  }
}

/**
 * История после автосинка: в заказы попадают только изменённые дни; null/пустой
 * список дат (дифф срезан лимитом или у изменения нет даты) — полный импорт.
 * Сбой не срывает опрос: листы уже сохранены, заказы можно дожать кнопкой,
 * а следующее изменение таблицы повторит импорт.
 */
async function importChangedOrders(changed: number, dates: string[] | null): Promise<void> {
  try {
    const result = await importOrderHistory(dates?.length ? dates : undefined);
    await audit(null, {
      action: 'sync',
      entity: 'store_order',
      entityId: 'order-history',
      title: `История заказов из Google-таблицы (авто): дат ${result.dates}, заказов ${result.orders}, позиций ${result.positions}`,
      details: {
        automatic: true,
        changed,
        dates: dates?.length ? dates : 'все (даты не восстановлены)',
        from: result.from,
        to: result.to,
        rounded: result.rounded,
        skipped: result.skipped,
      },
    });
  } catch (e) {
    console.error('[sheet] автоистория:', e instanceof Error ? e.message : e);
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
