// Срок годности рецептуры в днях: сохранение, проверка и снимок в подтверждённом заказе.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { accountingFixture } from './helpers/accounting';
import { productionScenario } from './helpers/production';

const f = accountingFixture();
const p = productionScenario(f);

function payload(r: any, extra: Record<string, unknown> = {}) {
  return {
    name: r.name, nameEn: r.nameEn, nameSr: r.nameSr,
    catalogId: r.catalogId, unitId: r.unitId, portionQty: r.portionQty,
    laborHours: r.laborHours, shelfLifeDays: r.shelfLifeDays, description: r.description,
    nodes: r.nodes.map((n: any) => ({
      materialId: n.materialId, subProductId: n.subProductId, qty: n.qty, lossPct: n.lossPct,
    })),
    skus: r.skus.map((s: any) => ({
      id: s.id, name: s.name, qtyBase: s.qtyBase, priceBasis: s.priceBasis, price: s.price,
      costPrice: s.costPrice, isActive: s.isActive, archived: s.archived,
      packageIds: s.packages.map((x: any) => x.id),
    })),
    ...extra,
  };
}

const recipeByName = async (name: string) =>
  (await p.read(f.api('admin', 'recipes'))).recipes.find((r: any) => r.name === name);

test('Срок годности рецепта: сохранение, проверка, права и снимок заказа', async () => {
  const initial = await recipeByName('Салат с морковью');
  assert.ok(initial);
  assert.equal(initial.shelfLifeDays, null);
  const base = payload(initial);
  const put = (body: object, role: 'admin' | 'office' = 'admin') =>
    f.api(role, 'recipes/' + initial.id, body, 'PUT');

  assert.equal((await put({ ...base, shelfLifeDays: 7 }, 'office')).status, 403);
  for (const bad of [0, -1, 1.5, 'abc', 3651, true]) {
    const res = await put({ ...base, shelfLifeDays: bad });
    assert.equal(res.status, 400, JSON.stringify(bad));
  }
  assert.deepEqual(await p.read(put({ ...base, shelfLifeDays: 7 })), { ok: true });
  assert.equal((await recipeByName('Салат с морковью')).shelfLifeDays, 7);
  const { rows: [stored] } = await f.pool.query('select shelf_life_days from products where id=$1', [initial.id]);
  assert.equal(stored.shelf_life_days, 7);

  // Старый клиент без поля не стирает значение, явное null — очищает.
  const { shelfLifeDays: _omit, ...without } = base;
  await p.read(put(without));
  assert.equal((await recipeByName('Салат с морковью')).shelfLifeDays, 7);
  await p.read(put({ ...base, shelfLifeDays: null }));
  assert.equal((await recipeByName('Салат с морковью')).shelfLifeDays, null);
  await p.read(put({ ...base, shelfLifeDays: 7 }));

  // Подтверждённый заказ запоминает срок в снимке техкарты и не зависит от позднейшей правки.
  await f.pool.query('update store_order_items set qty=2 where order_id=1');
  await p.confirm(1);
  let order = await p.read(f.api('office', 'production/order?orderId=1'));
  let card = order.lines[0].recipe.cards.find((c: any) => c.id === order.lines[0].nodeId);
  assert.equal(card.shelfLifeDays, 7);
  await p.read(put({ ...base, shelfLifeDays: 10 }));
  order = await p.read(f.api('office', 'production/order?orderId=1'));
  card = order.lines[0].recipe.cards.find((c: any) => c.id === order.lines[0].nodeId);
  assert.equal(card.shelfLifeDays, 7, 'подтверждённый снимок не меняется');
  assert.equal((await recipeByName('Салат с морковью')).shelfLifeDays, 10);
});
