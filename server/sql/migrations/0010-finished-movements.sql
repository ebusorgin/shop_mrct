-- Этап 2: журнал движений готовой продукции и операции центрального склада.
-- Карантин центрального склада хранится в pilot_batches.frozen, списания и
-- корректировки пересчёта — в pilot_central_events, каждое движение партии —
-- в pilot_batch_movements. Доступный остаток центра = remaining - reserved - frozen.

alter table pilot_batches
  add column frozen numeric not null default 0 check (frozen >= 0);
alter table pilot_batches
  add constraint pilot_batches_frozen_reserved_check check (frozen + reserved <= remaining);

create table pilot_central_events (
  id bigserial primary key,
  batch_id int not null references pilot_batches(id),
  kind text not null check (kind in ('hold','release','writeoff','surplus','shortage')),
  qty numeric not null check (qty > 0),
  reason_code text not null,
  reason text not null check (length(btrim(reason)) between 3 and 500),
  command_key text unique not null,
  actor_id int not null references users(id),
  created_at timestamptz not null default clock_timestamp()
);
create index pilot_central_events_batch_idx on pilot_central_events(batch_id);

create table pilot_finished_commands (
  command_key text primary key,
  request jsonb not null,
  result jsonb not null,
  created_at timestamptz not null default clock_timestamp()
);

create table pilot_batch_movements (
  id bigserial primary key,
  batch_id int not null references pilot_batches(id),
  kind text not null check (kind in ('produce','consume_prep','reserve','unreserve','ship','receive',
    'return_center','hold','release','writeoff','surplus','shortage')),
  qty numeric not null check (qty > 0),
  location text not null check (location in ('central','transit','store')),
  store_id int references stores(id),
  allocation_id int references pilot_allocations(id),
  reason_code text,
  reason text,
  command_key text not null,
  actor_id int references users(id),
  details jsonb not null default '{}',
  created_at timestamptz not null default clock_timestamp()
);
create index pilot_batch_movements_batch_idx on pilot_batch_movements(batch_id, id desc);
create index pilot_batch_movements_kind_idx on pilot_batch_movements(kind, id desc);
create index pilot_batch_movements_store_idx on pilot_batch_movements(store_id, id desc);

create table pilot_central_counts (
  id serial primary key,
  status text not null default 'counting' check (status in ('counting','submitted','approved','cancelled')),
  command_key text unique not null,
  started_by int not null references users(id),
  started_at timestamptz not null default clock_timestamp(),
  version text not null,
  snapshot jsonb not null,
  submit_key text unique,
  counted jsonb,
  submitted_by int references users(id),
  submitted_at timestamptz,
  decision_key text unique,
  decision_reason text,
  approved_by int references users(id),
  approved_at timestamptz,
  result jsonb
);
create index pilot_central_counts_status_idx on pilot_central_counts(status, id desc);

-- Совместимость со Stage 1: прежние колонки сохраняют имена и порядок,
-- новые поля добавляются в конец представления.
create or replace view pilot_finished_balances as
with day as materialized (
  select (clock_timestamp() at time zone 'Europe/Belgrade')::date as local_day
), balances as (
  select batch_id,
    coalesce(sum(in_transit), 0)::int as transit,
    coalesce(sum(on_hand), 0)::int as store_on_hand,
    coalesce(sum(frozen), 0)::int as store_frozen,
    coalesce(sum(available), 0)::int as store_available,
    coalesce(sum(in_transit), 0)::int as store_transit,
    coalesce(sum(written_off), 0)::int as store_written_off,
    coalesce(sum(returned_center), 0)::int as store_returned_center,
    coalesce(sum(quarantined), 0)::int as store_quarantined,
    coalesce(sum(unresolved), 0)::int as store_unresolved,
    coalesce(sum(shortage), 0)::int as store_shortage
  from pilot_store_balances
  group by batch_id
), ce as (
  select batch_id,
    coalesce(sum(qty) filter (where kind = 'writeoff'), 0) as written_off,
    coalesce(sum(qty) filter (where kind = 'surplus'), 0)
      - coalesce(sum(qty) filter (where kind = 'shortage'), 0) as adjusted
  from pilot_central_events
  group by batch_id
)
select
  b.id as batch_id,
  b.version_id,
  v.order_id,
  o.store_id as origin_store_id,
  origin_s.name as origin_store,
  b.product_id,
  b.sku_id,
  case when b.sku_id is null then 'prep' else 'sku' end as kind,
  b.formula_key,
  b.location_code,
  b.produced_on,
  b.expires_on,
  s.qty_base::float8 as sku_weight,
  b.facts->>'name' as name,
  b.facts->>'unit' as unit,
  (b.facts->>'waste')::float8 as waste,
  b.qty::float8 as qty,
  b.remaining::float8 as remaining,
  b.reserved::float8 as reserved,
  b.held,
  b.cost::float8 as cost,
  case when b.qty > 0 then (b.cost / b.qty)::float8 else 0 end as unit_cost,
  (b.expires_on - day.local_day)::int as expiry_days,
  case when b.expires_on <= day.local_day then 'expired'
       when b.expires_on <= day.local_day + 3 then 'soon'
       else 'ok' end as expiry_status,
  case when b.location_code = 'central' and not b.held
            and b.produced_on <= day.local_day and b.expires_on > day.local_day
       then greatest(b.remaining - b.reserved - b.frozen, 0)::float8
       else 0 end as central_available,
  coalesce(bal.transit, 0) as transit,
  coalesce(bal.store_on_hand, 0) as store_on_hand,
  coalesce(bal.store_frozen, 0) as store_frozen,
  coalesce(bal.store_available, 0) as store_available,
  coalesce(bal.store_transit, 0) as store_transit,
  coalesce(bal.store_written_off, 0) as store_written_off,
  coalesce(bal.store_returned_center, 0) as store_returned_center,
  coalesce(bal.store_quarantined, 0) as store_quarantined,
  coalesce(bal.store_unresolved, 0) as store_unresolved,
  coalesce(bal.store_shortage, 0) as store_shortage,
  b.frozen::float8 as central_frozen,
  coalesce(ce.written_off, 0)::float8 as central_written_off,
  coalesce(ce.adjusted, 0)::float8 as central_adjusted
from pilot_batches b
join pilot_order_versions v on v.id = b.version_id
join store_orders o on o.id = v.order_id
join stores origin_s on origin_s.id = o.store_id
left join product_skus s on s.id = b.sku_id
left join balances bal on bal.batch_id = b.id
left join ce on ce.batch_id = b.id
cross join day;
