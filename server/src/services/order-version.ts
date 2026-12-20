import { createHash } from 'node:crypto';
import type { PoolClient } from 'pg';
import { config } from '../config';
import { ApiError } from '../http';
import type { Actor } from './audit';
import type { IssuedLine } from './order-documents';

export type SourceCell = { packagingId:number; row:number; unit:string; value:number; packs:number; rounding:number };
export type Card = { id:number; name:string; unit:string; output:number; laborHours:number;
  shelfLifeDays:number|null;
  nodes:{ material:number|null; unitId:number|null; prep:number|null; qty:number; loss:number }[] };
export type Recipe = { cards:Card[]; packages:number[] };
export type Line = IssuedLine & { lineVersion:number; origin:string; sourceUnit:string;
  rounding:number; priceSource:string; recipe?:Recipe };
export type Plan = { id:number; date:string; storeId:number; storeName:string; confirmed:boolean;
  revision:number; versionId:number|null; lines:Line[] };

// Берём метку из PostgreSQL без потери микросекунд при преобразовании в JS Date.
// Смена комментария также меняет версию редактирования, даже если строки прежние.
export const editVersionSql = "o.id::text || '/' || extract(epoch from o.updated_at)::text";

export function checkEditVersion(expected: unknown, current: string | undefined, details: unknown) {
  if (config.batch && (expected ?? undefined) !== current) {
    throw new ApiError(409,'Заказ уже изменён. Сверьте актуальные данные перед сохранением', details);
  }
}

// PostgreSQL jsonb не гарантирует исходный порядок ключей.
export function fingerprint(input:unknown):string {
  return createHash('sha256').update(JSON.stringify(input,(_,v) =>
    v && typeof v==='object' && !Array.isArray(v) ? Object.fromEntries(Object.keys(v).sort().map(k=>[k,v[k]])) : v
  )).digest('hex');
}

// Заготовку можно использовать в другой фасовке, если совпадает её собственная
// рецептура со всеми вложенными картами. Название и цена на совместимость не влияют.
export function formulaKey(line:Line, prepId:number|null=null) {
  if (!line.recipe) throw new ApiError(409,'Нет версии техкарты');
  const cards = new Map(line.recipe.cards.map(card=>[card.id,card]));
  const used = new Set<number>();
  function include(id:number) {
    if (used.has(id)) return;
    const card = cards.get(id);
    if (!card) throw new ApiError(409,'Нет версии вложенной техкарты');
    used.add(id);
    for (const n of card.nodes) if (n.prep) include(n.prep);
  }
  const root = prepId ?? line.nodeId;
  include(root);
  const recipe = [...used].sort((a,b)=>a-b).map(id=>{
    const {unit,output,nodes} = cards.get(id)!;
    return {id,unit,output,nodes:[...nodes].sort((a,b)=>(a.material??0)-(b.material??0) || (a.prep??0)-(b.prep??0))};
  });
  const pack = prepId==null ? {sku:line.packagingId,weight:line.qtyBase,packages:line.recipe.packages} : null;
  return fingerprint({root,recipe,pack});
}

export async function recipeSnapshot(c:PoolClient, productId:number, skuId:number): Promise<Recipe> {
  const cards = new Map<number,Card>();
  const visiting = new Set<number>();
  async function visit(id:number) {
    if (visiting.has(id) || visiting.size>20) throw new ApiError(409,'Циклическая или слишком глубокая рецептура');
    if (cards.has(id)) return;
    visiting.add(id);
    const {rows:[p]} = await c.query(`select p.id,p.name,p.portion_qty::float8 output,u.code unit,
      coalesce(p.labor_hours,0)::float8 as "laborHours",p.shelf_life_days as "shelfLifeDays"
      from products p join units u on p.unit_id=u.id where p.id=$1`,[id]);
    if (!(p?.output>0)) throw new ApiError(409,'Не задан выход рецептуры №'+id);
    const {rows:nodes} = await c.query(`select n.material_id material,m.unit_id as "unitId",n.sub_product_id prep,n.qty::float8,
      coalesce(n.loss_pct,0)::float8 loss from product_nodes n left join materials m on m.id=n.material_id
      where n.product_id=$1 order by n.id`,[id]);
    if (!nodes.length) throw new ApiError(409,'Пустой состав у «'+p.name+'»');
    for (const n of nodes) {
      if (!(n.qty>0) || !(n.loss>=0 && n.loss<100) || !!n.prep===!!n.material)
        throw new ApiError(409,'Проверьте состав, количества и потери у «'+p.name+'»');
      if (n.prep) await visit(n.prep);
    }
    cards.set(id,{...p,nodes});
    visiting.delete(id);
  }
  await visit(productId);
  const {rows} = await c.query('select package_id from product_sku_packages where sku_id=$1 order by package_id',[skuId]);
  return {cards:[...cards.values()],packages:rows.map(p=>p.package_id)};
}

export async function orderPlan(c:PoolClient,id:number,withRecipe=true,source='office',cells:SourceCell[]=[]):Promise<Plan> {
  const {rows:[o]} = await c.query(`select o.id,o.delivery_date::text date,o.store_id as "storeId",s.name as "storeName",
      coalesce(v.confirmed,false) confirmed,coalesce(v.revision,0) revision,v.id as "versionId",v.lines
      from store_orders o join stores s on s.id=o.store_id left join lateral
        (select * from pilot_order_versions where order_id=o.id order by revision desc limit 1) v on true
      where o.id=$1`,[id]);
  if (!o) throw new ApiError(404,'Заказ не найден');
  if (o.confirmed) return o;
  const {rows} = await c.query(`select i.packaging_id as "packagingId",i.qty::int as "packQty",
      k.qty_base::float8 as "qtyBase",k.price_basis as "priceBasis",k.price::float8,k.cost_price::float8 cost,
      k.name as "packName",k.is_active and not k.archived valid,
      p.id as "nodeId",p.name,p.name_en as "nameEn",p.name_sr as "nameSr",p.catalog_id as "categoryId",
      pc.name as "categoryName",pc.color as "categoryColor",pc.position as "categoryPosition",
      u.code as "unitCode",u.dimension
    from store_order_items i join product_skus k on k.id=i.packaging_id join products p on p.id=k.product_id
    join units u on u.id=p.unit_id left join product_catalogs pc on pc.id=p.catalog_id
    where i.order_id=$1 order by i.packaging_id`,[id]);
  if (withRecipe && rows.length!==(await c.query('select 1 from store_order_items where order_id=$1',[id])).rowCount)
    throw new ApiError(409,'В заказе есть строки без привязки к фасовке или техкарте');
  for (const l of rows) {
    const prev = o.lines?.find((r:Line)=>r.packagingId===l.packagingId);
    const sameQuantity = prev && prev.packQty===l.packQty;
    const same = sameQuantity && ['price','priceBasis','qtyBase','nodeId'].every(k=>prev[k]===l[k]);
    const src = cells.filter(x=>x.packagingId===l.packagingId);
    l.lineVersion = same ? prev.lineVersion : (prev?.lineVersion ?? o.revision)+1;
    l.origin = sameQuantity ? prev.origin : source;
    l.sourceUnit = sameQuantity ? prev.sourceUnit : src[0]?.unit || 'уп';
    l.rounding = sameQuantity ? prev.rounding : src.reduce((sum,r)=>sum+r.rounding,0);
    l.priceSource = 'product_skus/'+l.packagingId;
    if (withRecipe) {
      if (!l.valid || !(l.qtyBase>0) || !(l.packQty>0)) throw new ApiError(409,'Проверьте активность, вес и количество фасовки №'+l.packagingId);
      l.recipe = await recipeSnapshot(c,l.nodeId,l.packagingId);
    }
  }
  return {...o,lines:rows};
}

export async function recordOrderVersion(c:PoolClient,id:number,source:'sheet'|'store'|'office'|'confirm',
    actor:Actor,cells:SourceCell[]=[],snapshot?:Plan) {
  if (!config.batch) return;
  const p = snapshot ?? await orderPlan(c,id,false,source,cells);
  if (p.confirmed) throw new ApiError(409,'Заказ уже передан в производство');
  if (source!=='confirm' && p.versionId && (await c.query(
    'select 1 from pilot_order_versions where id=$1 and lines=$2::jsonb',[p.versionId,JSON.stringify(p.lines)])).rowCount) return;
  const {rows:[v]} = await c.query(`insert into pilot_order_versions(order_id,revision,source,actor_id,lines,source_data,confirmed)
    values($1,$2,$3,$4,$5,$6,$7) returning id,revision`,
    [id,p.revision+1,source,actor?.id ?? 0,JSON.stringify(p.lines),JSON.stringify(cells),source==='confirm']);
  return v;
}
