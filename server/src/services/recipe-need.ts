import { PoolClient } from 'pg';
import { ApiError } from '../http';

/**
 * Раскрытие рецептуры новой модели (products -> product_nodes) в чистое сырьё.
 *
 * Выход рецептуры — products.portion_qty в единице блюда. Количество каждой связи задано
 * в единице ингредиента (сырьё — в своей, полуфабрикат — в единице полуфабриката).
 * Потери на связи увеличивают брутто: qty / (1 - loss_pct/100).
 */

export interface RawNeed {
  materialId: number;
  qty: number;
}

const round3 = (n: number): number => Math.round((n + Number.EPSILON) * 1000) / 1000;

interface RecipeRow {
  id: number;
  name: string;
  portion_qty: number | null;
}

async function loadRecipe(client: PoolClient, productId: number): Promise<RecipeRow> {
  const { rows } = await client.query<RecipeRow>(
    'select id, name, portion_qty::float8 as portion_qty from products where id = $1',
    [productId]
  );
  if (!rows.length) throw new ApiError(404, `Рецептура #${productId} не найдена`);
  return rows[0];
}

interface NodeRow {
  material_id: number | null;
  sub_product_id: number | null;
  qty: number;
  loss_pct: number;
  material_name: string | null;
  sub_name: string | null;
}

async function loadNodes(client: PoolClient, productId: number): Promise<NodeRow[]> {
  const { rows } = await client.query<NodeRow>(
    `select n.material_id, n.sub_product_id, n.qty::float8 as qty, coalesce(n.loss_pct,0)::float8 as loss_pct,
            m.name as material_name, sp.name as sub_name
       from product_nodes n
       left join materials m on m.id = n.material_id
       left join products sp on sp.id = n.sub_product_id
      where n.product_id = $1
      order by n.id`,
    [productId]
  );
  return rows;
}

function applyLoss(qty: number, lossPct: number): number {
  if (!Number.isFinite(lossPct) || lossPct<0 || lossPct>=100 || !(qty>0)) throw new ApiError(400,'Проверьте расход и потери. Допустимо от 0 до 100% исключительно');
  const loss = lossPct;
  return qty / (1 - loss / 100);
}

async function expandInto(
  client: PoolClient,
  productId: number,
  requiredOut: number,
  need: Map<number, number>,
  stack: Set<number>
): Promise<void> {
  if (stack.has(productId)) throw new ApiError(409, `Циклическая рецептура: продукт #${productId} входит сам в себя`);
  if (stack.size > 20) throw new ApiError(409, 'Слишком глубокая цепочка полуфабрикатов');
  const recipe = await loadRecipe(client, productId);
  const out = Number(recipe.portion_qty ?? 0);
  if (!(out > 0)) throw new ApiError(400, `У рецептуры «${recipe.name}» не задан выход (порция)`);
  const scale = requiredOut / out;
  const nodes = await loadNodes(client, productId);
  if (!nodes.length) throw new ApiError(409, `У рецептуры «${recipe.name}» пустой состав`);

  stack.add(productId);
  for (const n of nodes) {
    const gross = applyLoss(n.qty * scale, Number(n.loss_pct));
    if (n.material_id != null) {
      need.set(n.material_id, (need.get(n.material_id) ?? 0) + gross);
    } else if (n.sub_product_id != null) {
      await expandInto(client, n.sub_product_id, gross, need, stack);
    } else {
      throw new ApiError(409, `«${recipe.name}»: строка состава без сырья и без полуфабриката`);
    }
  }
  stack.delete(productId);
}

/** Потребность в сырье (в его базовых единицах) для выпуска requiredOut единиц продукта. */
export async function expandProductNeedTx(
  client: PoolClient,
  productId: number,
  requiredOut: number
): Promise<RawNeed[]> {
  const need = new Map<number, number>();
  await expandInto(client, productId, requiredOut, need, new Set());
  return [...need.entries()].map(([materialId, qty]) => ({ materialId, qty: round3(qty) }));
}

/** Себестоимость одной единицы продукта по текущей средней сырья (г/мл/шт). */
export async function recipeCostPerUnitTx(client: PoolClient, productId: number): Promise<number> {
  const precise = new Map<number,number>();
  await expandInto(client,productId,1,precise,new Set());
  const need = [...precise].map(([materialId,qty])=>({materialId,qty}));
  if (!need.length) return 0;
  const ids = need.map((n) => n.materialId);
  const { rows } = await client.query<{ id: number; avg: number }>(
    'select product_id as id, avg_cost::float8 as avg from stock where product_id = any($1::int[])',
    [ids]
  );
  const cost = new Map(rows.map((r) => [Number(r.id), Number(r.avg)]));
  return need.reduce((s, n) => s + n.qty * (cost.get(n.materialId) ?? 0), 0);
}

/** Себестоимость фасовки: цена за единицу продукта × вес/количество фасовки. */
export async function skuCostFromRecipeTx(
  client: PoolClient,
  productId: number,
  qtyBase: number,
  perUnit?: number
): Promise<number> {
  const unit = perUnit ?? (await recipeCostPerUnitTx(client, productId));
  return Math.round((unit * qtyBase + Number.EPSILON) * 100) / 100;
}
