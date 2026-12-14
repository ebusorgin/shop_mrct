-- Индексы под частые фильтры и соединения (P1, наблюдаемость/производительность).
-- Идемпотентно: на существующих базах создаётся один раз через schema_migrations.

create index if not exists waybill_items_waybill_idx on waybill_items (waybill_id);
create index if not exists store_order_items_packaging_idx on store_order_items (packaging_id);
create index if not exists movements_created_idx on movements (created_at);
create index if not exists movements_product_created_idx on movements (product_id, created_at);
