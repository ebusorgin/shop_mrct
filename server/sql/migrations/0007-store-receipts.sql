-- Отгрузка неизменна. Один акт на строку комплектации, одно решение офиса на акт.
create table pilot_store_receipts (
  allocation_id int primary key references pilot_allocations(id),
  accepted int not null check(accepted>=0),
  missing int not null check(missing>=0),
  damaged int not null check(damaged>=0),
  refused int not null check(refused>=0),
  excess int not null check(excess>=0),
  reason text not null,
  photo text,
  actor_id int not null,
  received_at timestamptz not null default clock_timestamp(),
  command_key text unique not null,
  decision text check(decision in ('returned','shortage','combined')),
  decision_reason text,
  decided_by int,
  decided_at timestamptz,
  decision_key text unique,
  check(missing=0 or excess=0),
  check((decision is null and num_nonnulls(decision_reason,decided_by,decided_at,decision_key)=0)
     or (decision is not null and num_nonnulls(decision_reason,decided_by,decided_at,decision_key)=4))
);
-- Возвращённое в центр хранится отдельно от доступного выпуска.
create view pilot_store_balances as
select a.id allocation_id, d.store_id, b.id batch_id, b.sku_id,
  case when r.allocation_id is null then a.qty else 0 end in_transit,
  coalesce(r.accepted,0) accepted,
  case when not b.held and b.expires_on>(clock_timestamp() at time zone 'Europe/Belgrade')::date
       then coalesce(r.accepted,0) else 0 end available,
  case when r.decision is null then coalesce(r.damaged+r.refused+r.excess,0) else 0 end quarantined,
  case when r.decision is not null then r.damaged+r.refused+r.excess else 0 end returned,
  case when r.decision is null then coalesce(r.missing,0) else 0 end unresolved,
  case when r.decision is not null then r.missing else 0 end shortage
from pilot_allocations a join order_documents d on d.id=a.document_id
join pilot_batches b on b.id=a.batch_id
left join pilot_store_receipts r on r.allocation_id=a.id
where a.state='transit';
