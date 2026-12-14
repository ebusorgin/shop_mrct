import { randomUUID } from 'crypto';
import pino from 'pino';
import pinoHttp from 'pino-http';

/**
 * Единый логгер сервера. Пишет в stdout структурированный JSON — его читают
 * PM2 (~/.pm2/logs) и journalctl в проде.
 *
 * LOG_LEVEL: fatal|error|warn|info|debug|trace|silent (по умолчанию info).
 * В тестах выставляется silent, чтобы запросы не засоряли вывод прогона.
 */
export const logger = pino({
  level: (process.env.LOG_LEVEL ?? '').trim() || 'info',
  // cookie и заголовок авторизации в лог не попадают никогда; set-cookie в ответе
  // везёт токен сессии — его тоже прячем.
  redact: {
    paths: [
      'req.headers.cookie',
      'req.headers.authorization',
      'headers.cookie',
      'headers.authorization',
      'res.headers["set-cookie"]',
    ],
    censor: '[redacted]',
  },
});

/** Разрешённые символы x-request-id: печатаемые, безопасные для логов и заголовков. */
const REQUEST_ID_RE = /[^A-Za-z0-9._:\-]/g;
const REQUEST_ID_MAX = 64;

/**
 * Внешний x-request-id (nginx, watchdog, клиент) принимаем только после чистки:
 * выкидываем всё, кроме букв/цифр/«._:-», режем до 64 символов. Пустой или мусорный
 * заголовок (например, из одних пробелов) превращается в null — тогда генерируем свой.
 */
export function sanitizeRequestId(raw: unknown): string | null {
  if (typeof raw !== 'string') return null;
  const clean = raw.replace(REQUEST_ID_RE, '').trim().slice(0, REQUEST_ID_MAX);
  // после чистки не должно остаться «мусора» вроде одних дефисов/точек
  return /[A-Za-z0-9]/.test(clean) ? clean : null;
}

/**
 * Middleware: id запроса (входящий или новый), заголовок ответа x-request-id,
 * строка лога «request completed/errored» с method, url, status, длительностью и id.
 */
export const requestLogger = pinoHttp({
  logger,
  // Проверки живости watchdog/деплоя идут часто — их не логируем, чтобы не забивать журнал.
  autoLogging: { ignore: (req) => req.url === '/api/health' },
  genReqId: (req, res) => {
    const id = sanitizeRequestId(req.headers['x-request-id']) ?? randomUUID();
    res.setHeader('x-request-id', id);
    return id;
  },
  customLogLevel: (_req, res, err) => {
    if (err || res.statusCode >= 500) return 'error';
    if (res.statusCode >= 400) return 'warn';
    return 'info';
  },
  // method/url дублируем плоскими полями (req.id -> requestId): по ним удобно фильтровать
  // в journalctl. Значения берём только из запроса — pino-http повторно вызывает
  // customProps при завершении ответа, и зависящие от res поля попали бы в лог дважды.
  // Статус и длительность пишутся штатными полями pino-http: res.statusCode, responseTime.
  customProps: (req) => ({
    requestId: req.id,
    method: req.method,
    url: (req as { originalUrl?: string }).originalUrl ?? req.url,
  }),
});
