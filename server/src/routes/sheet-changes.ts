/** История изменений Google-таблицы: кто и когда что поменял (по ячейкам). */
import { Router } from 'express';
import { pool } from '../db';
import { ApiError, wrap } from '../http';

export const sheetChangesRouter = Router();

function isoDate(value: unknown, fallback: string): string {
  if (value == null || value === '') return fallback;
  const s = String(value);
  const d = new Date(`${s}T00:00:00Z`);
  if (!/^\d{4}-\d{2}-\d{2}$/.test(s) || Number.isNaN(d.getTime()) || d.toISOString().slice(0, 10) !== s) {
    throw new ApiError(400, 'Дата требуется в формате YYYY-MM-DD');
  }
  return s;
}

sheetChangesRouter.get(
  '/',
  wrap(async (req, res) => {
    const today = new Date().toISOString().slice(0, 10);
    const monthAgo = new Date(Date.now() - 30 * 86400000).toISOString().slice(0, 10);
    const from = isoDate(req.query.from, monthAgo);
    const to = isoDate(req.query.to, today);
    const limit = Math.min(500, Math.max(1, Number(req.query.limit ?? 200) || 200));
    const q = String(req.query.q ?? '').trim();
    const tab = String(req.query.tab ?? '').trim();
    const { rows } = await pool.query(
      `select c.id, c.detected_at as "detectedAt", c.sync_login as "syncLogin",
              c.tab_name as "tabName", to_char(c.delivery_date, 'YYYY-MM-DD') as "deliveryDate",
              c.cell, c.row_label as "rowLabel", c.column_label as "columnLabel",
              c.change_kind as "changeKind", c.store_id as "storeId", s.code as "storeCode",
              c.packaging_id as "packagingId", c.old_value as "oldValue", c.new_value as "newValue"
         from sheet_changes c
         left join stores s on s.id = c.store_id
        where c.detected_at::date between $1::date and $2::date
          and ($3::text = '' or c.tab_name = $3::text)
          and ($4::text = '' or c.row_label ilike '%' || $4 || '%' or c.column_label ilike '%' || $4 || '%'
               or coalesce(c.old_value,'') ilike '%' || $4 || '%' or coalesce(c.new_value,'') ilike '%' || $4 || '%')
        order by c.detected_at desc, c.id desc
        limit $5`,
      [from, to, tab, q, limit]
    );
    const total = await pool.query(
      `select count(*)::int as n from sheet_changes where detected_at::date between $1::date and $2::date`,
      [from, to]
    );
    const tabs = await pool.query<{ name: string }>(
      `select distinct tab_name as name from sheet_changes order by 1`
    );
    res.json({ from, to, total: total.rows[0].n, items: rows, tabs: tabs.rows.map((r) => r.name) });
  })
);
