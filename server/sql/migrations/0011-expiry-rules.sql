-- Этап 3: правила сроков готовой продукции, динамические представления остатков
-- и журнал отправленных уведомлений о сроках/карантине.
-- Правила лежат в app_settings.finished_expiry:
--   warningDays (по умолчанию 3), minShelfDaysOnShip (0), expiryDateInclusive (false).
-- Представления читают настройки безопасно: при отсутствии/некорректном значении
-- действуют прежние значения по умолчанию.

create table pilot_expiry_notices (
  notice_key text primary key,
  signature text not null,
  notified_at timestamptz not null default now()
);

-- Совместимость со Stage В3/В2: прежние колонки сохраняют имена, порядок и смысл,
-- меняется только правило годности дня окончания срока (inclusive).
create or replace view pilot_store_balances as
with day as materialized (
  select (clock_timestamp() at time zone 'Europe/Belgrade')::date as local_day,
    coalesce((select case when jsonb_typeof(value->'expiryDateInclusive')='boolean'
      then (value->>'expiryDateInclusive')::boolean end
      from app_settings where key='finished_expiry'), false) as inclusive
), e as (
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
  case when not held
            and (expires_on > day.local_day
                 or (day.inclusive and expires_on = day.local_day))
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
  (held or not (expires_on > day.local_day
                or (day.inclusive and expires_on = day.local_day))) as blocked
from base cross join day;

-- Совместимость со Stage 1/2: все колонки 0010 сохраняются в том же порядке.
-- expiry_status и central_available используют правила из app_settings.
create or replace view pilot_finished_balances as
with day as materialized (
  select (clock_timestamp() at time zone 'Europe/Belgrade')::date as local_day,
    coalesce((select case when jsonb_typeof(value->'warningDays')='number'
        and (value->>'warningDays') ~ '^[0-9]+(\.0+)?$'
        and (value->>'warningDays')::numeric <= 30
        then (value->>'warningDays')::numeric::int end
      from app_settings where key='finished_expiry'), 3)::int as warning_days,
    coalesce((select case when jsonb_typeof(value->'expiryDateInclusive')='boolean'
      then (value->>'expiryDateInclusive')::boolean end
      from app_settings where key='finished_expiry'), false) as inclusive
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
  case when (day.inclusive and b.expires_on < day.local_day)
            or (not day.inclusive and b.expires_on <= day.local_day) then 'expired'
       when (b.expires_on - day.local_day) <= day.warning_days then 'soon'
       else 'ok' end as expiry_status,
  case when b.location_code = 'central' and not b.held
            and b.produced_on <= day.local_day
            and (b.expires_on > day.local_day
                 or (day.inclusive and b.expires_on = day.local_day))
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
