-- 2026-12-02: фото тары (правится в настройках); цена тары — это packages.avg_cost.
-- Схема также идемпотентно догоняется из sql/init.sql при старте сервера.

BEGIN;

ALTER TABLE packages ADD COLUMN IF NOT EXISTS photo_mime text;
ALTER TABLE packages ADD COLUMN IF NOT EXISTS photo_data bytea;
ALTER TABLE packages ADD COLUMN IF NOT EXISTS photo_at timestamptz;

COMMENT ON COLUMN packages.avg_cost IS 'Средневзвешенная себестоимость одной штуки (правится в настройках).';
COMMENT ON COLUMN packages.photo_mime IS 'MIME-тип фото тары.';
COMMENT ON COLUMN packages.photo_data IS 'Фото тары, байты в БД.';
COMMENT ON COLUMN packages.photo_at IS 'Когда фото тары обновлялось.';

COMMIT;
