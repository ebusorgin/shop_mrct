-- Дополнение к pilot-baseline.sql. Только агрегаты из CRM тестового стенда.
-- psql -X -v ON_ERROR_STOP=1 -d mixpilot_crm -f scripts/pilot-accounting-audit.sql
\set ON_ERROR_STOP on
begin isolation level repeatable read read only;
set local statement_timeout = '12s';
set local lock_timeout = '2s';
do $$
begin
  if current_database() <> 'mixpilot_crm' or current_user <> 'mixpilot'
     or current_setting('port') <> '5544' or current_setting('transaction_read_only') <> 'on' then
    raise exception 'Нужна сессия чтения в CRM тестового стенда';
  end if;
end $$;
select current_timestamp as snapshot_time, current_setting('TimeZone') as zone;

select count(*) as active_materials, count(shelf_life_days) as with_shelf_life,
       count(*) filter(where s.qty>0) as positive,
       count(*) filter(where s.qty>0 and shelf_life_days is null) as positive_without_norm,
       count(*) filter(where m.min_stock>0 and s.product_id is null) as missing_with_min
  from materials m left join stock s on s.product_id=m.id where m.active;

select status, count(*) as lots, count(*) filter(where qty_left>0) as positive,
       count(*) filter(where qty_left<0 or qty_left>qty) as invalid_quantity,
       count(*) filter(where qty_left>0 and expires_on is null) as unknown_expiry,
       count(*) filter(where qty_left>0 and expires_on<=current_date) as due_or_expired,
       count(*) filter(where qty_left>0 and received_on>current_date) as future
  from stock_lots group by status order by status;

select type, doc_type, count(*) as movements, count(lot_id) as linked
  from movements group by type,doc_type order by type,doc_type;
select w.status, count(distinct w.id) as documents, count(i.id) as lines,
       count(i.stock_qty) as with_conversion_snapshot,
       count(distinct w.id) filter(where w.doc_date>current_date) as future
  from waybills w left join waybill_items i on i.waybill_id=w.id group by w.status order by w.status;
select count(distinct w.id) as documents, count(*) as dashboard_count
  from waybills w left join waybill_items i on i.waybill_id=w.id
 where w.doc_date>=date_trunc('month',current_date) and w.status<>'reversed';

-- Достижимость сырья по действующим картам, без моделирования выпуска.
-- Повторные пути к сырью учитываем один раз на SKU. Цикл прерываем до рекурсии.
with recursive tree(sku,product_id,path,cycle) as (
  select id, product_id, array[product_id], false from product_skus where is_active and not archived
  union all
  select t.sku,n.sub_product_id,t.path || n.sub_product_id,n.sub_product_id=any(t.path)
    from tree t join product_nodes n on n.product_id=t.product_id
   where not t.cycle and cardinality(t.path)<=21 and n.sub_product_id is not null
)
select count(distinct t.sku) as skus,
       count(distinct t.sku) filter(where t.cycle or cardinality(t.path)>21) as cycle_or_deep,
       count(distinct t.sku) filter(where coalesce(p.portion_qty,0)<=0 or coalesce(pk.qty_base,0)<=0
                                           or n.id is null or n.qty<=0 or n.loss_pct>=100) as invalid_node,
       count(distinct t.sku) filter(where coalesce(pk.cost_price,0)<=0) as missing_card_cost,
       count(distinct n.material_id) as materials,
       count(distinct n.material_id) filter(where s.qty is null) as missing_stock,
       count(distinct n.material_id) filter(where s.qty=0) as zero_stock,
       count(distinct t.sku) filter(where n.material_id is not null and coalesce(s.qty,0)<=0) as skus_missing_stock,
       count(distinct t.sku) filter(where n.material_id is not null and coalesce(s.avg_cost,0)<=0) as skus_missing_cost
  from tree t join products p on p.id=t.product_id join product_skus pk on pk.id=t.sku
  left join product_nodes n on n.product_id=t.product_id left join stock s on s.product_id=n.material_id;

select (select count(*) from store_orders) as orders,
       (select count(*) from order_documents) as issued,
       (select count(*) from store_delivery_writeoffs) as delivery_writeoffs,
       (select count(*) from package_movements) as package_movements,
       (select count(*) from packages where qty>0) as package_positive;
select count(o.id) as past_orders, count(d.id) as past_documents,
       count(*) filter(where d.id is null) as no_document, count(*) filter(where o.id is null) as no_order
  from store_orders o full join order_documents d using(delivery_date,store_id)
 where delivery_date<current_date;

-- Обе стороны сворачиваем по ключу. Отдельно сравниваем с текущей карточкой,
-- разница цен после выписки сама по себе допустима.
with issued as (
  select d.delivery_date,d.store_id,j."packagingId" sku,sum(j."packQty") qty,
         bool_or(j.price is distinct from p.price) price_changed, bool_or(not p.is_active) inactive_now,
         bool_or((j."qtyBase",j."priceBasis") is distinct from (p.qty_base,p.price_basis)) unit_changed
    from order_documents d
    cross join lateral jsonb_to_recordset(d.lines) j("packagingId" int, "packQty" numeric, price numeric,
                                                      "qtyBase" numeric, "priceBasis" text)
    left join product_skus p on p.id=j."packagingId"
   where d.delivery_date<current_date group by 1,2,3
), ordered as (
  select o.delivery_date,o.store_id,i.packaging_id sku,sum(i.qty) qty
    from store_orders o join store_order_items i on i.order_id=o.id
   where o.delivery_date<current_date group by 1,2,3
), comparison as (
  select delivery_date,store_id,sku,i.qty issued_qty,o.qty ordered_qty,inactive_now,
         i.qty is distinct from o.qty differs,price_changed,unit_changed,
         h.updated_at>d.issued_at as order_updated_later
    from issued i full join ordered o using(delivery_date,store_id,sku)
    left join store_orders h using(delivery_date,store_id)
    left join order_documents d using(delivery_date,store_id)
)
select periods.label, count(*) as pairs,
       count(distinct (delivery_date,store_id)) filter(where differs) as affected_orders,
       count(distinct store_id) filter(where differs) as affected_stores,
       count(distinct delivery_date) filter(where differs) as affected_days,
       count(distinct (delivery_date,store_id)) filter(where differs and order_updated_later) as updated_after_issue,
       count(distinct (delivery_date,store_id)) filter(where differs and delivery_date<date '2026-11-01') as before_november,
       count(*) filter(where issued_qty is null) as only_order,
       count(*) filter(where ordered_qty is null) as only_document,
       count(*) filter(where ordered_qty is null and inactive_now) as only_document_inactive,
       count(*) filter(where ordered_qty<>issued_qty) as different_qty,
       count(*) filter(where price_changed) as different_current_price,
       count(*) filter(where unit_changed) as different_current_basis
  from comparison cross join (values ('all',null::date),('28d',current_date-28)) periods(label,since)
 where periods.since is null or delivery_date>=periods.since
 group by periods.label order by periods.label;

-- Подбор учебного примера из заказов двух доступных на тесте точек.
-- Без названий и цен. Положительный остаток не гарантирует достаточного количества.
with recursive demand as (
  select i.packaging_id sku,count(distinct delivery_date) days,sum(i.qty) packs
    from store_orders o join store_order_items i on i.order_id=o.id
   where o.store_id in (103,104) and delivery_date>=current_date-28 and delivery_date<current_date
   group by 1
), tree(sku,id,path) as (
  select id,product_id,array[product_id] from product_skus where is_active and not archived
  union all
  select t.sku,n.sub_product_id,t.path||n.sub_product_id from tree t join product_nodes n on n.product_id=t.id
   where n.sub_product_id is not null and not n.sub_product_id=any(t.path) and cardinality(t.path)<22
), ingredients as (
  select distinct t.sku,n.material_id from tree t join product_nodes n on t.id=n.product_id
   where n.material_id is not null
)
select sku,pk.product_id,pk.qty_base,u.code,count(*) materials,
       count(*) filter(where s.qty is null) missing,count(*) filter(where s.qty=0) zero_qty,
       count(*) filter(where s.qty>0) positive,count(m.shelf_life_days) with_norm,d.days,d.packs
  from ingredients i join demand d using(sku) join product_skus pk on pk.id=i.sku
  join products p on p.id=pk.product_id join units u on u.id=p.unit_id
  join materials m on m.id=i.material_id left join stock s on s.product_id=i.material_id
 group by sku,pk.product_id,pk.qty_base,u.code,d.days,d.packs
 order by count(*) filter(where coalesce(s.qty,0)=0),count(*),d.days desc,d.packs desc,sku limit 6;
rollback;
