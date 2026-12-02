/**
 * Словарь «как в накладной» → «как на складе».
 *
 * Главный кейс — KRASTAVAC KG (WFC, 26-3501-082324): словарь знал только
 * newName «огурцы свежие», и строка каждый раз просила создать новую позицию,
 * хотя товар на складе уже был. Совет словаря обязан сверяться с каталогом.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { matchByMeaning, type CatalogLike } from '../src/services/product-lexicon';

function catalogOf(items: { id: number; name: string; aliases?: string[] }[]): {
  list: CatalogLike[];
  byNormName: Map<string, CatalogLike>;
  byAlias: Map<string, CatalogLike>;
  norm: (s: string) => string;
} {
  const norm = (s: string): string =>
    s.toLowerCase().replace(/ё/g, 'е').replace(/[^а-яa-z0-9]+/g, ' ').trim();
  const list = items.map((i) => ({
    id: i.id,
    name: i.name,
    category: 'овощи',
    unitCode: 'г',
    aliases: i.aliases ?? [],
  }));
  const byNormName = new Map(list.map((p) => [norm(p.name), p]));
  const byAlias = new Map<string, CatalogLike>();
  for (const p of list) for (const a of p.aliases) byAlias.set(norm(a), p);
  return { list, byNormName, byAlias, norm };
}

test('KRASTAVAC KG находит уже заведённые «огурцы свежие» через словарь', () => {
  const c = catalogOf([{ id: 332, name: 'огурцы свежие' }]);
  const r = matchByMeaning('KRASTAVAC KG', c.list, c.byNormName, c.byAlias);
  assert.ok(r.match, 'должно быть совпадение, а не «создать новую»');
  assert.equal(r.match!.product.id, 332);
  assert.equal(r.match!.via, 'lexicon');
  assert.equal(r.hint, null);
});

test('без товара на складе словарь по-прежнему предлагает создать «огурцы свежие»', () => {
  const c = catalogOf([{ id: 1, name: 'картофель' }]);
  const r = matchByMeaning('KRASTAVAC KG', c.list, c.byNormName, c.byAlias);
  assert.equal(r.match, null);
  assert.equal(r.hint?.name, 'огурцы свежие');
  assert.equal(r.hint?.category, 'овощи');
});

test('точное имя и псевдоним остаются сильнее словаря', () => {
  const c = catalogOf([{ id: 10, name: 'огурцы свежие' }, { id: 11, name: 'огурцы солёные' }]);
  const byAlias = new Map(c.byAlias);
  byAlias.set('krastavac kg', c.list[1]);
  const r = matchByMeaning('KRASTAVAC KG', c.list, c.byNormName, byAlias);
  assert.equal(r.match?.product.id, 11);
  assert.equal(r.match?.via, 'alias');
});

test('солёные огурцы и свежие не путаются', () => {
  const c = catalogOf([{ id: 10, name: 'огурцы свежие' }, { id: 11, name: 'огурцы солёные' }]);
  const fresh = matchByMeaning('KRASTAVAC SVEZI', c.list, c.byNormName, c.byAlias);
  const pickled = matchByMeaning('KRASTAVAC ARO', c.list, c.byNormName, c.byAlias);
  assert.equal(fresh.match?.product.id, 10);
  assert.equal(pickled.match?.product.id, 11);
});
