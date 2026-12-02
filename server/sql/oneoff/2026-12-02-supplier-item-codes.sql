-- 2026-12-02: запомнить шифры поставщиков из уже проведённых накладных.
-- «Шифра -> товар» сильнее любого написания: проведённая накладная подтверждена
-- человеком, поэтому в следующих документах строка узнаётся сразу. Если поставщик
-- в накладной не распознан, шифра сохраняется без supplier_id и применяется только
-- когда во всех записях код ведёт к одному товару.
-- Идемпотентно: повторный запуск не дублирует, а только уточняет счётчик и дату.

BEGIN;

INSERT INTO supplier_item_codes (supplier_id, code, product_id, raw_name, posted_count, last_posted_at)
SELECT supplier_id,
       code,
       (array_agg(product_id ORDER BY updated_at DESC))[1],
       (array_agg(raw_name ORDER BY updated_at DESC))[1],
       count(*)::int,
       max(updated_at)
  FROM (
    SELECT s.id AS supplier_id,
           btrim(it->>'supplierCode') AS code,
           (it->'match'->>'productId')::int AS product_id,
           coalesce(btrim(it->>'rawName'), '') AS raw_name,
           j.updated_at
      FROM import_jobs j
      JOIN waybills w ON w.id = j.waybill_id
      LEFT JOIN suppliers s ON lower(btrim(s.name)) = lower(btrim(w.supplier))
     CROSS JOIN LATERAL jsonb_array_elements(j.result->'items') it
     WHERE j.status = 'posted'
       AND coalesce(btrim(it->>'supplierCode'), '') <> ''
       AND (it->'match'->>'productId') IS NOT NULL
       AND EXISTS (SELECT 1 FROM materials m WHERE m.id = (it->'match'->>'productId')::int)
  ) t
 GROUP BY supplier_id, code
ON CONFLICT (supplier_id, code) DO UPDATE
   SET product_id = excluded.product_id,
       raw_name = excluded.raw_name,
       posted_count = greatest(supplier_item_codes.posted_count, excluded.posted_count),
       last_posted_at = greatest(supplier_item_codes.last_posted_at, excluded.last_posted_at);

-- Псевдонимы, заведённые этими накладными, получают поставщика и шифру.
UPDATE product_aliases a
   SET supplier_id = s.id,
       supplier_code = btrim(it->>'supplierCode')
  FROM import_jobs j
  JOIN waybills w ON w.id = j.waybill_id
  JOIN suppliers s ON lower(btrim(s.name)) = lower(btrim(w.supplier))
 CROSS JOIN LATERAL jsonb_array_elements(j.result->'items') it
 WHERE j.status = 'posted'
   AND a.product_id = (it->'match'->>'productId')::int
   AND a.alias_raw = btrim(it->>'rawName')
   AND a.supplier_id IS NULL;

COMMIT;
