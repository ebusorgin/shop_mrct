-- ============================================================
-- 0001 — legacy cleanup.
-- Перенесено из sql/init.sql: разрушительный DDL больше не выполняется
-- на каждом старте сервиса, а применяется один раз и фиксируется в реестре
-- schema_migrations (см. src/init-db.ts).
--
-- Все операторы идемпотентны: безопасны и на чистой базе (объектов нет),
-- и на существующей (объекты удаляются при первом применении).
-- ============================================================

-- ---------- Очистка от удалённых модулей ----------

drop table if exists order_changes cascade;
drop table if exists orders cascade;
drop table if exists order_tabs cascade;
drop table if exists order_categories cascade;
drop table if exists writeoff_runs cascade;
drop function if exists orders_audit_fn() cascade;

-- Старая история выпусков заменена новой моделью; таблицы больше не используются.
drop table if exists production_batch_items cascade;
drop table if exists production_batches cascade;

-- Старая модель полуфабрикатов/техкарт удалена; рецептуры живут в products/product_nodes.
drop table if exists product_packagings cascade;
drop table if exists tech_card_items cascade;
drop table if exists tech_cards cascade;
drop table if exists semi_inputs cascade;
drop table if exists semi_products cascade;

-- Исторические колонки старой модели больше не нужны.
alter table if exists store_order_items drop column if exists legacy_packaging_id;
