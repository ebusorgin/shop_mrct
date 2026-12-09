/** Web Push: подписка браузера офисного сотрудника, отписка и проверочное уведомление. */
import { Router } from 'express';
import { pool } from '../db';
import { ApiError, wrap } from '../http';
import { pushPublicKey, sendPushToUser } from '../services/push';

export const pushRouter = Router();

/** Разрешены только настоящие push-сервисы браузеров: подписка не должна превращаться в SSRF. */
const PUSH_HOSTS = [
  /^fcm\.googleapis\.com$/i,
  /^android\.googleapis\.com$/i,
  /^updates\.push\.services\.mozilla\.com$/i,
  /^[a-z0-9.-]+\.push\.services\.mozilla\.com$/i,
  /^[a-z0-9.-]+\.notify\.windows\.com$/i,
  /^web\.push\.apple\.com$/i,
  /^[a-z0-9.-]+\.push\.apple\.com$/i,
];

function pushEndpoint(value: string): URL {
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    throw new ApiError(400, 'Некорректный адрес подписки');
  }
  if (url.protocol !== 'https:' || !PUSH_HOSTS.some((re) => re.test(url.hostname))) {
    throw new ApiError(400, 'Адрес подписки не относится к сервису push-уведомлений');
  }
  return url;
}

/** Публичный ключ VAPID — по нему браузер создаёт подписку. */
pushRouter.get(
  '/key',
  wrap(async (_req, res) => {
    res.json({ publicKey: await pushPublicKey() });
  })
);

pushRouter.post(
  '/subscribe',
  wrap(async (req, res) => {
    const sub = (req.body as { subscription?: Record<string, unknown> } | undefined)?.subscription;
    const keys = (sub?.keys ?? {}) as Record<string, unknown>;
    const endpoint = typeof sub?.endpoint === 'string' ? sub.endpoint.trim() : '';
    const p256dh = typeof keys.p256dh === 'string' ? keys.p256dh.trim() : '';
    const auth = typeof keys.auth === 'string' ? keys.auth.trim() : '';
    if (!/^https:\/\/[^\s]+$/i.test(endpoint) || endpoint.length > 2048) {
      throw new ApiError(400, 'Некорректный адрес подписки');
    }
    pushEndpoint(endpoint);
    if (!/^[A-Za-z0-9_-]{20,200}$/.test(p256dh) || !/^[A-Za-z0-9_-]{8,64}$/.test(auth)) {
      throw new ApiError(400, 'Некорректные ключи подписки');
    }
    const userAgent = (req.headers['user-agent'] ?? '').toString().slice(0, 300) || null;
    await pool.query(
      `insert into push_subscriptions (user_id, endpoint, p256dh, auth, user_agent)
       values ($1, $2, $3, $4, $5)
       on conflict (endpoint) do update
         set user_id = excluded.user_id, p256dh = excluded.p256dh, auth = excluded.auth,
             user_agent = excluded.user_agent, last_seen_at = now()`,
      [req.user!.id, endpoint, p256dh, auth, userAgent]
    );
    res.json({ ok: true });
  })
);

pushRouter.post(
  '/unsubscribe',
  wrap(async (req, res) => {
    const endpoint = (req.body as { endpoint?: unknown } | undefined)?.endpoint;
    if (typeof endpoint === 'string' && endpoint) {
      await pool.query('delete from push_subscriptions where user_id = $1 and endpoint = $2', [
        req.user!.id,
        endpoint,
      ]);
    }
    res.json({ ok: true });
  })
);

/** Проверка: уведомление со звуком приходит только на подписки текущего пользователя. */
pushRouter.post(
  '/test',
  wrap(async (req, res) => {
    const sent = await sendPushToUser(req.user!.id, {
      title: 'MIX markt CRM',
      body: 'Проверка уведомлений: звук и всплывающее окно работают.',
      url: '/sheet-changes',
      kind: 'test',
    });
    res.json({ sent });
  })
);
