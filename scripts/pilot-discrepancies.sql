-- psql -XqAt -v ON_ERROR_STOP=1 -d <crm> -f scripts/pilot-discrepancies.sql > report.md
-- Хранить вне репозитория и стенда. Только показатели учёта и идентификаторы.
begin isolation level repeatable read read only;
set local statement_timeout = '15s';
set local lock_timeout = '2s';
select format('# Первичная сверка на %s',current_date);
select format(E'\nЗаказы и выданные документы с %s по %s включительно. Количества в упаковках. Склад на момент сверки.',
              current_date-28, current_date-1);
select E'\n## Заказы и Otpremnica\n\nОфису нужно сверить изменения после выписки с журналом. Прочерк означает отсутствие строки. Разница равна количеству в документе минус заказ, если обе строки известны.\n';
select '| Дата | Точка | Заказ | Otpremnica | SKU | Заказано | В документе | Разница |';
select '|---|---:|---:|---|---:|---:|---:|---:|';
with docs as (
  select d.id, d.delivery_date, d.store_id, d.doc_year, d.doc_no, o.id order_id, d.lines
    from order_documents d left join store_orders o using (store_id, delivery_date)
   where d.delivery_date>=current_date-28 and d.delivery_date<current_date
), issued as (
  select d.id, (item->>'packagingId')::int sku, sum((item->>'packQty')::numeric) qty
    from docs d cross join lateral jsonb_array_elements(d.lines) item group by 1,2
), ordered as (
  select d.id, i.packaging_id sku, i.qty from docs d join store_order_items i on i.order_id=d.order_id
)
select format('| %s | %s | %s | %s-%s | %s | %s | %s | %s |',
              d.delivery_date, d.store_id, d.order_id, d.doc_year, d.doc_no, sku,
              coalesce(o.qty::text,'—'), coalesce(i.qty::text,'—'), coalesce((i.qty-o.qty)::text,'—'))
  from ordered o full join issued i using (id,sku) join docs d using(id)
 where o.qty is distinct from i.qty order by d.delivery_date,d.store_id,sku;

select E'\n## Материалы с расхождением\n\nСкладу и финансисту нужно подтвердить физический остаток и стоимость. Начальные партии нельзя проводить повторным приходом.\n';
select '| Материал | Ед. | Остаток | Журнал | Партии | Не покрыто партиями |';
select '|---:|---|---:|---:|---:|---:|';
select format('| %s | %s | %s | %s | %s | %s |',m.id,u.code,s.qty,coalesce(j.qty,0),coalesce(l.qty,0),s.qty-coalesce(l.qty,0))
  from materials m join stock s on s.product_id=m.id join units u on u.id=m.unit_id
  left join (select product_id,sum(qty) qty from movements group by 1) j on j.product_id=m.id
  left join (select product_id,sum(qty_left) qty from stock_lots group by 1) l on l.product_id=m.id
 where s.qty<>coalesce(j.qty,0) or s.qty<>coalesce(l.qty,0) order by m.id;
select E'\n## Материалы без строки остатка\n\nСклад проверяет по ID, нужен ли учёт. Пропуск не подтверждает нулевой остаток.\n';
select string_agg(m.id::text, ', ' order by m.id) from materials m left join stock s on s.product_id=m.id where s.product_id is null;
select E'\n## Фасовки без связи с тарой\n\nТехнолог проверяет по ID, нужна ли тара и какая норма действует на упаковку.\n';
select string_agg(s.id::text, ', ' order by s.id) from product_skus s where s.is_active and not s.archived
   and not exists(select 1 from product_sku_packages p where p.sku_id=s.id);
select E'\n## Контроль списаний по датам\n\nОфис и цех проверяют, как учитывали расход. Отсутствие записи в журнале доставки не доказывает, что сырьё не списывали другим способом.\n';
select '| Дата | Заказы | Без записи о списании | Двойное покрытие |';
select '|---|---:|---:|---:|';
select format('| %s | %s | %s | %s |',delivery_date,count(*),count(*) filter(where n=0),count(*) filter(where n>1))
from (
  select o.delivery_date, (select count(*) from store_delivery_writeoffs w where w.delivery_date=o.delivery_date
       and (w.store_id is null or w.store_id=o.store_id)) n
    from store_orders o where o.delivery_date>=current_date-28 and o.delivery_date<current_date
) x group by delivery_date order by delivery_date;
select E'\nРешения пока не внесены. Для каждого исправления записать ответственного, основание, номер документа и дату повторной сверки.';
rollback;
