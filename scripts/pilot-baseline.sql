-- psql -X -v ON_ERROR_STOP=1 -d <crm> -f scripts/pilot-baseline.sql
-- 28 завершённых календарных дней. Нет строки склада ≠ подтверждённый ноль.
begin isolation level repeatable read read only;
set local statement_timeout = '15s';
set local lock_timeout = '2s';
select current_database(), current_date - 28 as first_day, current_date - 1 as last_day;

with balances as (
  select m.id, m.active, u.code, s.qty, s.avg_cost, coalesce(j.qty,0) as journal, coalesce(l.qty,0) as lots
    from materials m left join units u on u.id=m.unit_id
    left join stock s on s.product_id=m.id
    left join (select product_id, sum(qty) as qty from movements group by product_id) j on j.product_id=m.id
    left join (select product_id, sum(qty_left) as qty from stock_lots group by product_id) l on l.product_id=m.id
)
select count(*) materials, count(qty) stock_rows, count(*) filter(where qty is null) missing,
       count(*) filter(where qty < 0) negative, count(*) filter(where qty <> journal) journal_mismatch,
       count(*) filter(where qty is null and (journal<>0 or lots<>0)) orphan_balances,
       count(*) filter(where qty > lots) uncovered, count(*) filter(where qty < lots) excess_lots,
       count(*) filter(where qty<>0 and not active) inactive_balance,
       count(*) filter(where qty<>0 and avg_cost<=0) unknown_cost,
       count(*) filter(where code is null) unknown_unit
from balances;

select count(*) packages, count(*) filter(where p.qty <> coalesce(j.qty,0)) as journal_mismatch,
       count(*) filter(where p.qty <> 0 and p.avg_cost <= 0) unknown_cost
  from packages p left join (select package_id,sum(qty) qty from package_movements group by package_id) j
  on j.package_id=p.id;
select count(*) active_skus, count(*) filter(where not exists
  (select 1 from product_sku_packages k where k.sku_id=s.id)) without_package_link
  from product_skus s where s.is_active and not s.archived;

select count(*) receipt_lines, count(*) filter(where i.unit_id<>m.unit_id) cross_unit,
       count(*) filter(where not exists(select 1 from movements mv where mv.doc_type='waybill'
         and mv.doc_id=w.id and mv.product_id=i.product_id and mv.type='receipt')) no_receipt_movement,
       count(*) filter(where w.status='reversed') reversed_lines
  from waybills w join waybill_items i on i.waybill_id=w.id join materials m on m.id=i.product_id
 where w.doc_date>=current_date-28 and w.doc_date<current_date;
select count(*) repeated_material_groups from (
  select w.id, i.product_id from waybills w join waybill_items i on i.waybill_id=w.id
   where w.doc_date>=current_date-28 and w.doc_date<current_date
   group by w.id,i.product_id having count(*)>1
) x;

with orders as (
  select o.*, d.id as document, d.doc_no as issued_no, d.doc_year as issued_year,
    (select count(*) from store_delivery_writeoffs w where w.delivery_date=o.delivery_date
       and (w.store_id is null or w.store_id=o.store_id)) as writeoffs
    from store_orders o left join order_documents d using (store_id, delivery_date)
   where o.delivery_date>=current_date-28 and o.delivery_date<current_date
)
select count(*) orders, count(distinct delivery_date) delivery_days, count(document) issued,
       count(*) filter(where document is null) missing_doc,
       count(*) filter(where document is not null and (doc_year,doc_no) is distinct from (issued_year,issued_no)) number_diff,
       count(*) filter(where writeoffs=0) no_writeoff_record, count(*) filter(where writeoffs>1) overlapping_writeoffs
  from orders;

with docs as (
  select d.id, o.id as order_id, d.lines
    from order_documents d left join store_orders o using (store_id, delivery_date)
   where d.delivery_date>=current_date-28 and d.delivery_date<current_date
), issued as (
  select d.id, (item->>'packagingId')::int as sku, sum((item->>'packQty')::numeric) qty
    from docs d cross join lateral jsonb_array_elements(d.lines) item group by 1,2
), ordered as (
  select d.id, i.packaging_id as sku, i.qty from docs d join store_order_items i on i.order_id=d.order_id
)
select count(*) line_pairs, count(*) filter(where i.id is null) missing_in_doc,
       count(*) filter(where o.id is null) missing_in_order,
       count(*) filter(where o.qty<>i.qty) different_qty
  from ordered o full join issued i using (id,sku);
rollback;
