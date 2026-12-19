import { config } from '../config';

// Общий источник для архива, месячного экспорта и отчётов. После выписки
// состав, база расчёта и цены берутся только из документа этой точки.
export function accountingLines() {
  return `lateral (
    select i.packaging_id, i.qty::float8 qty, pk.qty_base::float8 qty_base, pk.price_basis,
           pk.name pack_name, pk.price::float8 price, pk.cost_price::float8 cost_price,
           tc.id product_id, tc.name, tc.name_en, tc.name_sr, tc.catalog_id,
           c.name catalog_name, c.color catalog_color, u.dimension, u.code, false issued
      from store_order_items i join product_skus pk on pk.id=i.packaging_id
      join products tc on tc.id=pk.product_id join units u on u.id=tc.unit_id
      left join product_catalogs c on c.id=tc.catalog_id
     where i.order_id=o.id
    ${config.pilot ? `and not exists(select 1 from order_documents d
            where d.store_id=o.store_id and d.delivery_date=o.delivery_date)
    union all
    select l."packagingId", l."packQty", l."qtyBase", l."priceBasis", l."packName", l.price,
           l.cost, l."nodeId", l.name, l."nameEn", l."nameSr", l."categoryId",
           l."categoryName", l."categoryColor", l.dimension, l."unitCode", true
      from order_documents d cross join lateral jsonb_to_recordset(d.lines) as l(
        "packagingId" int, "packQty" float8, "qtyBase" float8, "priceBasis" text, "packName" text,
        price float8, cost float8, "nodeId" int, name text, "nameEn" text, "nameSr" text,
        "categoryId" int, "categoryName" text, "categoryColor" text, dimension text, "unitCode" text)
     where d.store_id=o.store_id and d.delivery_date=o.delivery_date` : ''}
  ) i on true`;
}
