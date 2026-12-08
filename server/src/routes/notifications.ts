/** Уведомления офиса: список и отметка «прочитано». */
import { Router } from 'express';
import { pool } from '../db';
import { wrap } from '../http';

export const notificationsRouter = Router();

notificationsRouter.get(
  '/',
  wrap(async (_req, res) => {
    const { rows } = await pool.query(
      `select id, created_at as "createdAt", kind, title, body, link, read_at as "readAt"
         from notifications order by created_at desc limit 50`
    );
    const unread = await pool.query('select count(*)::int as n from notifications where read_at is null');
    res.json({ unread: unread.rows[0].n, items: rows });
  })
);

notificationsRouter.post(
  '/read',
  wrap(async (req, res) => {
    const body = (req.body ?? {}) as { all?: unknown; ids?: unknown };
    const actorId = req.user?.id ?? null;
    if (body.all === true) {
      await pool.query('update notifications set read_at = now(), read_by = $1 where read_at is null', [actorId]);
    } else if (Array.isArray(body.ids)) {
      const ids = body.ids.map(Number).filter((n) => Number.isInteger(n) && n > 0);
      if (ids.length) {
        await pool.query(
          'update notifications set read_at = now(), read_by = $1 where read_at is null and id = any($2::bigint[])',
          [actorId, ids]
        );
      }
    }
    res.json({ ok: true });
  })
);
