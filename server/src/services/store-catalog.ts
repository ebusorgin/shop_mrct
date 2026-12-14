/**
 * Каталог продукции для заказа магазина и проверка доступности фасовок.
 * Источник — новая модель products + product_skus; таблицы старой карты
 * (prod_nodes/prod_packagings) удалены из схемы.
 */
import type { PoolClient } from 'pg';
import { pool } from '../db';
import { ApiError } from '../http';
import { packagingLabel, packagingWeight } from './packagings';

export interface StoreCatalogItem {
  id: number;
  cardId: number;
  name: string;
  nameEn: string;
  nameSr: string;
  note: string;
  qtyBase: number;
  minOrder: number;
  unitCode: string;
  catalogId: number | null;
  catalogName: string | null;
  catalogIcon: string | null;
  catalogColor: string | null;
}

interface CatalogRow {
  id: number;
  cardId: number;
  productName: string;
  productNameEn: string;
  productNameSr: string;
  note: string;
  qtyBase: number;
  unitCode: string;
  catalogId: number | null;
  catalogName: string | null;
  catalogIcon: string | null;
  catalogColor: string | null;
}

/** Строка на каждую активную фасовку: название рецептуры + вес упаковки. */
export async function storeOrderCatalog(): Promise<StoreCatalogItem[]> {
  const { rows } = await pool.query<CatalogRow>(`
    select s.id,
           p.id as "cardId",
           p.name as "productName",
           p.name_en as "productNameEn",
           p.name_sr as "productNameSr",
           p.description as note,
           s.qty_base::float8 as "qtyBase",
           u.code as "unitCode",
           p.catalog_id as "catalogId",
           cc.name as "catalogName",
           cc.icon as "catalogIcon",
           cc.color as "catalogColor"
      from product_skus s
      join products p on p.id = s.product_id
      join units u on u.id = p.unit_id
      left join product_catalogs cc on cc.id = p.catalog_id
     where s.is_active and not s.archived
     order by cc.position nulls last, cc.name nulls last, p.name, s.qty_base`);

  return rows.map((r) => {
    const packaging = packagingWeight(r.qtyBase, r.unitCode);
    return {
      id: r.id,
      cardId: r.cardId,
      name: packagingLabel(r.productName, packaging),
      nameEn: packagingLabel(r.productNameEn, packaging),
      nameSr: packagingLabel(r.productNameSr, packaging),
      note: r.note,
      // В новой модели SKU минимального заказа нет — шаг заказа 1 упаковка.
      minOrder: 1,
      qtyBase: r.qtyBase,
      unitCode: r.unitCode,
      catalogId: r.catalogId,
      catalogName: r.catalogName,
      catalogIcon: r.catalogIcon,
      catalogColor: r.catalogColor,
    };
  });
}

/**
 * Проверяет, что все фасовки активны и не в архиве.
 * С клиентом транзакции и `lock` дополнительно блокирует строки FOR SHARE,
 * чтобы фасовку не сняли между проверкой и вставкой позиций заказа.
 */
export async function ensureOrderableSkus(
  ids: number[],
  opts: { client?: PoolClient; lock?: boolean } = {}
): Promise<void> {
  const unique = [...new Set(ids)];
  const db = opts.client ?? pool;
  const { rows } = await db.query<{ id: number }>(
    `select id from product_skus
      where is_active and not archived and id = any($1::int[])
      ${opts.lock ? 'for share' : ''}`,
    [unique]
  );
  if (rows.length !== unique.length) {
    throw new ApiError(400, 'Часть позиций больше не доступна для заказа');
  }
}
