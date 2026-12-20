-- Этап 1: реестр склада готовой продукции и сроки годности (только чтение).
-- Партии выпуска дополняются остатками точек из pilot_store_balances, срок считается
-- на местный день Белграда: просрочено <= сегодня, скоро <= сегодня + 3, иначе годно.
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
       then greatest(b.remaining - b.reserved, 0)::float8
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
  coalesce(bal.store_shortage, 0) as store_shortage
from pilot_batches b
join pilot_order_versions v on v.id = b.version_id
join store_orders o on o.id = v.order_id
join stores origin_s on origin_s.id = o.store_id
left join product_skus s on s.id = b.sku_id
left join balances bal on bal.batch_id = b.id
cross join day;
