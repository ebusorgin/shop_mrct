import { pool } from '../db';
import { config } from '../config';

export interface NearExpiryRow {
  lotId: number | null;
  productId: number;
  name: string;
  unitCode: string;
  qty: number;
  receiptDate: string;
  expiryDate: string | null;
  expiryDays: number | null;
  status: 'expired' | 'soon' | 'unknown';
}

// Полные итоги считаются независимо от лимита подробного списка.
export async function expiryTotals() {
  if (!config.pilot) return null;
  const { rows: [row] } = await pool.query(`
    with cutoff as (select (now() at time zone 'Europe/Belgrade')::date as local_day),
    lots as (select l.* from stock_lots l where status='active' and qty_left>0 and location_code='central'),
    gaps as (select u.code, s.qty-coalesce(t.qty,0) as gap
      from stock s join materials m on s.product_id=m.id and m.active join units u on u.id=m.unit_id
      left join (select product_id,sum(qty_left) qty from stock_lots where status='active' group by product_id) t
        on t.product_id=s.product_id)
    select count(*) filter(where expires_on <= local_day)::int expired,
      count(*) filter(where expires_on>local_day and expires_on<=local_day+3)::int soon,
      count(*) filter(where expires_on is null and (expiry_source<>'indefinite' or p.shelf_life_days is not null))::int unknown,
      count(*) filter(where held)::int held,
      count(*) filter(where unit_cost<=0)::int as "unknownCost",
      (select count(*)::int from gaps where gap<>0) uncovered,
      (select coalesce(jsonb_object_agg(code,qty),'{}') from
        (select code,sum(gap) qty from gaps where gap>0 group by code) totals) as "uncoveredByUnit"
    from lots join materials p on p.id=lots.product_id cross join cutoff`);
  return row;
}

export async function nearExpiryRows(limit = 200): Promise<NearExpiryRow[]> {
  if (config.pilot) {
    // На стенде известен фактический срок конкретной партии. Пропуски не дополняем нормативом.
    const { rows } = await pool.query<NearExpiryRow>(
      `select l.id::float8 as "lotId", p.id as "productId", p.name, u.code as "unitCode", l.qty_left::float8 as qty,
              l.received_on::text as "receiptDate", l.expires_on::text as "expiryDate",
              l.expires_on - local_day as "expiryDays", l.supplier_batch as "supplierBatch",
              case when l.expires_on is null then 'unknown'
                   when l.expires_on <= local_day then 'expired' else 'soon' end as status
         from stock_lots l join materials p on p.id=l.product_id join units u on u.id=p.unit_id
         cross join (select (now() at time zone 'Europe/Belgrade')::date local_day) d
        where l.status='active' and l.qty_left>0 and l.location_code='central'
          and ((l.expires_on is null and (l.expiry_source<>'indefinite' or p.shelf_life_days is not null))
               or l.expires_on<=local_day+3)
        order by l.expires_on nulls last, l.received_on, l.id limit $1`, [limit]
    );
    return rows;
  }
  const { rows } = await pool.query<NearExpiryRow>(
    `with r as (
       select i.product_id, w.doc_date as d,
              coalesce(sum(i.qty), 0)::numeric as q
         from waybill_items i
         join waybills w on w.id = i.waybill_id and w.status <> 'reversed'
        group by i.product_id, w.doc_date
     ),
     m as (
       select product_id, d,
              greatest(0, -coalesce(sum(delta), 0)) as q
         from (select product_id, created_at::date as d, qty as delta
                 from movements where type = 'writeoff'
               union all
               select product_id, created_at::date as d, -qty as delta
                 from movements where type = 'adjustment' and qty < 0) x
        group by product_id, d
     ),
     u as (
       select product_id, d, q, 0::int as src from r
       union all
       select product_id, d, q, 1::int as src from m
     ),
     w as (
       select product_id, d, q, src,
              coalesce(sum(q) filter (where src = 1)
                         over (partition by product_id order by d, src
                               rows between unbounded preceding and 1 preceding), 0) as cum_before
         from u
     ),
     b as (
       select product_id, d, q, src, cum_before,
              coalesce(sum(q) filter (where src = 0)
                         over (partition by product_id order by d, src
                               rows between unbounded preceding and 1 preceding), 0) as cum_in
         from w
     ),
     batch as (
       select b.product_id, b.d, b.q,
              greatest(0, least(b.q, coalesce(s.qty, 0) - (b.cum_in - b.cum_before)))::float8 as remaining
         from b
         left join stock s on s.product_id = b.product_id
        where b.src = 0
     )
     select null::bigint as "lotId", p.id as "productId",
            p.name,
            u.code as "unitCode",
            bt.remaining as qty,
            to_char(bt.d, 'YYYY-MM-DD') as "receiptDate",
            to_char(bt.d + make_interval(days => p.shelf_life_days), 'YYYY-MM-DD') as "expiryDate",
            (bt.d + make_interval(days => p.shelf_life_days))::date - current_date as "expiryDays",
            case when bt.d + make_interval(days => p.shelf_life_days) <= current_date
                 then 'expired' else 'soon' end as status
       from batch bt
       join materials p on p.id = bt.product_id and p.active
       join units u on u.id = p.unit_id
      where p.shelf_life_days is not null
        and bt.remaining > 0
        and bt.d + make_interval(days => p.shelf_life_days) <= current_date + 3
      order by bt.d + make_interval(days => p.shelf_life_days) asc
      limit $1`,
    [limit]
  );
  return rows;
}
