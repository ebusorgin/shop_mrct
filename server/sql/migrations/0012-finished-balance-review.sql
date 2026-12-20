-- Единый набор настроек для выпуска, отгрузки и витрин. Как и в
-- normalizeFinishedExpiry, пропущенный ключ получает значение по умолчанию,
-- а ошибка хотя бы в одном из переданных полей обнуляет весь набор.
create view pilot_finished_expiry_rules as
with combined as (
  select '{"warningDays":3,"minShelfDaysOnShip":0,"expiryDateInclusive":false}'::jsonb ||
    coalesce((select value from app_settings where key='finished_expiry'
      and jsonb_typeof(value)='object'), '{}'::jsonb) as opts
), parsed as (
  select case when jsonb_typeof(opts->'warningDays')='number' then (opts->>'warningDays')::numeric end as warning,
    case when jsonb_typeof(opts->'minShelfDaysOnShip')='number' then (opts->>'minShelfDaysOnShip')::numeric end as minimum,
    case when jsonb_typeof(opts->'expiryDateInclusive')='boolean' then (opts->>'expiryDateInclusive')::boolean end as inclusive
  from combined
), checked as (
  select *, warning between 0 and 30 and warning=trunc(warning)
    and minimum between 0 and 365 and minimum=trunc(minimum) and inclusive is not null as valid
  from parsed
)
select case when valid then warning::int else 3 end as warning_days,
       case when valid then minimum::int else 0 end as min_shelf_days_on_ship,
       case when valid then inclusive else false end as expiry_date_inclusive
from checked;

-- Для многошагового чтения используем единый день снимка. В транзакциях записи
-- берём день начала текущего оператора после получения необходимых блокировок.
create or replace view pilot_store_balances as
with day as materialized (
  select ((case when current_setting('transaction_read_only') = 'on' then transaction_timestamp()
                else statement_timestamp() end) at time zone 'Europe/Belgrade')::date as local_day,
    warning_days, expiry_date_inclusive as inclusive
  from pilot_finished_expiry_rules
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
  case when not held and produced_on <= day.local_day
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
  (held or produced_on > day.local_day or not (expires_on > day.local_day
                or (day.inclusive and expires_on = day.local_day))) as blocked
from base cross join day;

-- Один запрос для полного реестра и для фильтра по точке. Остаток центра
-- общий для партии. Показатели точек и транзит ограничиваются до агрегации.
create function pilot_finished_at(target_store integer)
returns table (
  batch_id int, version_id int, order_id int, origin_store_id int, origin_store text,
  product_id int, sku_id int, kind text, formula_key text, location_code text,
  produced_on date, expires_on date, sku_weight float8, name text, unit text, waste float8,
  qty float8, remaining float8, reserved float8, held boolean, cost float8, unit_cost float8,
  expiry_days int, expiry_status text, central_available float8, transit int,
  store_on_hand int, store_frozen int, store_available int, store_transit int,
  store_written_off int, store_returned_center int, store_quarantined int,
  store_unresolved int, store_shortage int, central_frozen float8,
  central_written_off float8, central_adjusted float8, returned_to_center int,
  has_destination boolean, has_stock boolean
)
language sql stable as $$
with day as materialized (
  select ((case when current_setting('transaction_read_only') = 'on' then transaction_timestamp()
                else statement_timestamp() end) at time zone 'Europe/Belgrade')::date as local_day,
    warning_days, expiry_date_inclusive as inclusive
  from pilot_finished_expiry_rules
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
    coalesce(sum(shortage), 0)::int as store_shortage,
    coalesce(sum(returned + returned_center), 0)::int as returns
  from pilot_store_balances
  where target_store is null or store_id = target_store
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
  sku.weight as sku_weight,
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
  coalesce(ce.adjusted, 0)::float8 as central_adjusted,
  coalesce(bal.returns, 0) as returned_to_center,
  bal.batch_id is not null as has_destination,
  ((target_store is null and b.remaining > 0) or coalesce(
    bal.transit > 0 or bal.store_on_hand > 0 or bal.store_quarantined > 0 or bal.returns > 0, false)) as has_stock
from pilot_batches b
join pilot_order_versions v on v.id = b.version_id
join store_orders o on o.id = v.order_id
join stores origin_s on origin_s.id = o.store_id
-- Масса берётся из подтверждённого заказа. Поздняя правка каталога не меняет партию.
left join lateral (
  select (line->>'qtyBase')::float8 as weight from jsonb_array_elements(v.lines) line
  where (line->>'packagingId')::int=b.sku_id limit 1
) sku on true
left join balances bal on bal.batch_id = b.id
left join ce on ce.batch_id = b.id
cross join day
$$;

create or replace view pilot_finished_balances as
select * from pilot_finished_at(null);
