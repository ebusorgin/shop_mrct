/**
 * Web Push офисным сотрудникам: подписки браузеров, VAPID-ключи и отправка.
 * Ключи создаются один раз и лежат в app_settings (ключ push), наружу отдаётся только публичный.
 */
import * as webpush from 'web-push';
import { config } from '../config';
import { pool } from '../db';

export interface PushPayload {
  title: string;
  body: string;
  url?: string;
  id?: number;
  kind?: string;
}

interface VapidKeys {
  publicKey: string;
  privateKey: string;
}

interface SubscriptionRow {
  id: number;
  endpoint: string;
  p256dh: string;
  auth: string;
}

const APP_KEY = 'push';
const SUBJECT = process.env.PUSH_SUBJECT ?? 'https://mix.severomorets.com';

let keysPromise: Promise<VapidKeys> | null = null;

async function readKeys(): Promise<VapidKeys | null> {
  const { rows } = await pool.query<{ value: VapidKeys }>(
    'select value from app_settings where key = $1',
    [APP_KEY]
  );
  const value = rows[0]?.value;
  return value?.publicKey && value?.privateKey ? value : null;
}

async function loadKeys(): Promise<VapidKeys> {
  const existing = await readKeys();
  if (existing) return existing;
  const generated = webpush.generateVAPIDKeys();
  await pool.query(
    `insert into app_settings (key, value) values ($1, $2)
     on conflict (key) do nothing`,
    [APP_KEY, JSON.stringify(generated)]
  );
  // Параллельный старт мог создать ключи первым — перечитываем фактическое значение.
  return (await readKeys()) ?? generated;
}

async function vapid(): Promise<VapidKeys> {
  keysPromise ??= loadKeys()
    .then((keys) => {
      webpush.setVapidDetails(SUBJECT, keys.publicKey, keys.privateKey);
      return keys;
    })
    .catch((e) => {
      keysPromise = null;
      throw e;
    });
  return keysPromise;
}

export async function pushPublicKey(): Promise<string> {
  return (await vapid()).publicKey;
}

async function deliver(subscriptions: SubscriptionRow[], payload: PushPayload): Promise<number> {
  if (!config.jobs.push || !subscriptions.length) return 0;
  await vapid();
  const data = JSON.stringify(payload);
  let sent = 0;
  await Promise.all(
    subscriptions.map(async (sub) => {
      try {
        await webpush.sendNotification(
          { endpoint: sub.endpoint, keys: { p256dh: sub.p256dh, auth: sub.auth } },
          data,
          { TTL: 3600, urgency: 'high' }
        );
        sent += 1;
      } catch (e) {
        const status = (e as { statusCode?: number }).statusCode;
        if (status === 404 || status === 410) {
          await pool.query('delete from push_subscriptions where id = $1', [sub.id]);
        } else {
          console.warn('[push] отправка не удалась:', status ?? (e instanceof Error ? e.message : e));
        }
      }
    })
  );
  return sent;
}

/** Всем офисным сотрудникам (у магазинных пользователей store_id заполнен). */
export async function sendPushToOffice(payload: PushPayload): Promise<number> {
  const { rows } = await pool.query<SubscriptionRow>(
    `select ps.id, ps.endpoint, ps.p256dh, ps.auth
       from push_subscriptions ps
       join users u on u.id = ps.user_id
      where u.active and u.store_id is null`
  );
  return deliver(rows, payload);
}

/** Только подписки одного пользователя — для кнопки «Проверить уведомление». */
export async function sendPushToUser(userId: number, payload: PushPayload): Promise<number> {
  const { rows } = await pool.query<SubscriptionRow>(
    `select ps.id, ps.endpoint, ps.p256dh, ps.auth
       from push_subscriptions ps
       join users u on u.id = ps.user_id
      where u.active and ps.user_id = $1`,
    [userId]
  );
  return deliver(rows, payload);
}
