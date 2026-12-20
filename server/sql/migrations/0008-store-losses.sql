-- Этап В3: потери, карантин и слепой пересчёт остатков магазина.
-- Доступный остаток = принято + излишки пересчёта − недостачи пересчёта − удержания + снятия.
-- Списание и возврат в центр расходуют только удержанное (карантинное) количество.

create table pilot_store_events (
  id bigserial primary key,
  allocation_id int not null references pilot_allocations(id),
  batch_id int not null references pilot_batches(id),
  kind text not null check (kind in ('hold','release','writeoff','return_center','surplus','shortage')),
  qty int not null check (qty>0),
  reason_code text not null,
  reason text not null check (length(btrim(reason)) between 3 and 500),
  command_key text unique not null,
  actor_id int not null references users(id),
  created_at timestamptz not null default clock_timestamp()
);
create index pilot_store_events_alloc_idx on pilot_store_events(allocation_id, id);
create index pilot_store_events_batch_idx on pilot_store_events(batch_id);

create table pilot_loss_commands (
  command_key text primary key,
  request jsonb not null,
  result jsonb not null,
  created_at timestamptz not null default clock_timestamp()
);

create table pilot_recalls (
  id serial primary key,
  command_key text unique not null,
  source_lot_id bigint not null references stock_lots(id),
  lot_ids jsonb not null,
  batch_ids jsonb not null,
  reason text not null check (length(btrim(reason)) between 3 and 500),
  actor_id int not null references users(id),
  created_at timestamptz not null default clock_timestamp(),
  release_key text unique,
  release_reason text,
  released_by int references users(id),
  released_at timestamptz
);

create table pilot_store_counts (
  id serial primary key,
  store_id int not null references stores(id),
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
create index pilot_store_counts_store_idx on pilot_store_counts(store_id, status, id desc);

-- Совместимость с В1: прежние колонки сохраняют смысл, новые добавляются в конец.
create or replace view pilot_store_balances as
with e as (
  select allocation_id,
    coalesce(sum(qty) filter (where kind='hold'),0)::int holds,
    coalesce(sum(qty) filter (where kind='release'),0)::int releases,
    coalesce(sum(qty) filter (where kind='writeoff'),0)::int written,
    coalesce(sum(qty) filter (where kind='return_center'),0)::int returned_center,
    coalesce(sum(qty) filter (where kind='surplus'),0)::int surplus,
    coalesce(sum(qty) filter (where kind='shortage'),0)::int shortage_adj
  from pilot_store_events group by allocation_id
), base as (
  select a.id allocation_id, d.store_id, b.id batch_id, b.sku_id, a.qty alloc_qty,
    r.allocation_id is not null has_receipt,
    coalesce(r.accepted,0) accepted,
    coalesce(e.surplus,0)-coalesce(e.shortage_adj,0) adjusted,
    coalesce(e.holds,0)-coalesce(e.releases,0)-coalesce(e.written,0)-coalesce(e.returned_center,0) frozen,
    coalesce(e.written,0) written_off,
    coalesce(e.returned_center,0) returned_center,
    coalesce(e.surplus,0) surplus,
    coalesce(e.shortage_adj,0) shortage_adj,
    coalesce(r.missing,0) missing, coalesce(r.damaged,0) damaged, coalesce(r.refused,0) refused,
    coalesce(r.excess,0) excess, r.decision,
    b.held, b.expires_on, b.produced_on
  from pilot_allocations a join order_documents d on d.id=a.document_id
  join pilot_batches b on b.id=a.batch_id
  left join pilot_store_receipts r on r.allocation_id=a.id
  left join e on e.allocation_id=a.id
  where a.state='transit'
)
select allocation_id, store_id, batch_id, sku_id,
  case when not has_receipt then alloc_qty else 0 end in_transit,
  accepted,
  case when not held and expires_on>(clock_timestamp() at time zone 'Europe/Belgrade')::date
       then greatest(accepted+adjusted-written_off-returned_center-frozen,0) else 0 end available,
  case when decision is null then damaged+refused+excess else 0 end quarantined,
  case when decision is not null then damaged+refused+excess else 0 end returned,
  case when decision is null then missing else 0 end unresolved,
  case when decision is not null then missing else 0 end shortage,
  accepted+adjusted-written_off-returned_center as on_hand,
  frozen,
  written_off,
  returned_center,
  adjusted,
  (held or expires_on<=(clock_timestamp() at time zone 'Europe/Belgrade')::date) as blocked
from base;
