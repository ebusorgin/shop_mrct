-- Существующие документы остаются без снимка. Восстанавливать коэффициент задним числом нельзя.
alter table waybill_items
  add column stock_unit_id int references units(id),
  add column stock_qty numeric check (stock_qty > 0),
  add column conversion_factor numeric check (conversion_factor > 0),
  add column stock_unit_cost numeric,
  add constraint receipt_snapshot_complete check
    (num_nonnulls(stock_unit_id, stock_qty, conversion_factor, stock_unit_cost) in (0, 4));

alter table stock_lots
  add column waybill_item_id int references waybill_items(id),
  add column supplier_batch text,
  add column expires_on date,
  add column expiry_source text not null default 'unknown' check (expiry_source in ('unknown', 'document')),
  add column status text not null default 'active' check (status in ('active', 'reversed')),
  add column location_code text not null default 'central',
  add constraint lot_expiry_source check ((expires_on is null) = (expiry_source = 'unknown')),
  add constraint reversed_lot_empty check (status <> 'reversed' or qty_left = 0);
create index stock_lots_item_idx on stock_lots(waybill_item_id) where waybill_item_id is not null;
