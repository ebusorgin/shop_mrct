-- Старые количества и движения остаются без изменений.
alter table stock_lots
  add column reserved_qty numeric not null default 0,
  add column held boolean not null default false,
  add column document_qty numeric,
  add column document_price numeric,
  drop constraint stock_lots_expiry_source_check,
  drop constraint lot_expiry_source,
  add constraint lot_expiry_source check (
    (expires_on is null and expiry_source in ('unknown','indefinite')) or
    (expires_on is not null and expiry_source in ('document','inventory','verified'))),
  add constraint lot_balance_range check
    (qty > 0 and qty_left between 0 and qty and reserved_qty between 0 and qty_left) not valid;
create index pilot_lot_fefo_idx on stock_lots (product_id, expires_on, received_on, id)
  where status='active' and qty_left>0;

create table pilot_stock_counts (
  id serial primary key,
  product_id int not null references materials(id),
  cutoff timestamptz not null default clock_timestamp(),
  counted_by int not null,
  snapshot jsonb not null,
  closed_at timestamptz,
  closed_by int,
  reason text,
  parts jsonb,
  lot_ids jsonb
);
create table pilot_lot_acts (
  id serial primary key,
  command_key text unique not null,
  lot_id bigint not null references stock_lots(id),
  product_id int not null references materials(id),
  waybill_id int references waybills(id),
  kind text not null check(kind in ('shortage','surplus','loss','return','hold','release','verify')),
  reason text not null check (btrim(reason)<>''),
  qty numeric not null,
  unit_cost numeric not null,
  actor_id int not null,
  created_at timestamptz not null default now(),
  request jsonb not null,
  result jsonb
);
create index pilot_act_lot_idx on pilot_lot_acts(lot_id,id);

-- Доступность на дату операции. Поступление должно состояться и на дату расхода,
-- и физически к текущему дню. Отсутствие норматива не означает бессрочность.
create function pilot_lot_block(l stock_lots, shelf_days int, operation_day date)
returns text language sql stable as $$
  select case
    when l.status <> 'active' or l.qty_left <= 0 then 'closed'
    when l.location_code <> 'central' then 'location'
    when l.held then 'hold'
    when l.received_on > least(operation_day,(now() at time zone 'Europe/Belgrade')::date) then 'future'
    when l.expires_on <= operation_day then 'expired'
    when l.expires_on is null and (l.expiry_source <> 'indefinite' or shelf_days is not null) then 'unknown'
    when l.unit_cost <= 0 then 'cost'
    when l.qty_left <= l.reserved_qty then 'reserved'
  end
$$;
