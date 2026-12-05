/**
 * Наши юрлица (производство и магазины-точки) — полноценные поставщики,
 * но узнаются только по блоку продавца: на внешних бланках наши реквизиты
 * напечатаны как получатель.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  applySupplierMatch,
  isOwnCompany,
  matchSupplier,
  type SupplierRef,
} from '../src/services/supplier-match';

const ref = (patch: Partial<SupplierRef> & { name: string }): SupplierRef => {
  const base: SupplierRef = {
    id: 1,
    code: 'x',
    legalName: '',
    pib: '',
    mb: '',
    gln: '',
    accounts: [],
    own: false,
    ...patch,
  } as SupplierRef;
  return { ...base, own: isOwnCompany({ name: base.name, legalName: base.legalName, pib: base.pib, mb: base.mb }) };
};

const STORE = ref({ id: 211, code: 'mix-markt-38109', name: 'Mix Markt 38109 DOO', pib: '114851058' });
const GASTRO = ref({ id: 220, code: 'mix-markt-gastro', name: 'Mix Markt Gastro', pib: '114917301' });
const WFC = ref({ id: 1, code: 'wfc', name: 'WFC', legalName: 'WFC DOO BEOGRAD', pib: '114314751', gln: '8607000460005' });
const METRO = ref({ id: 3, code: 'metro', name: 'METRO', legalName: 'METRO CASH & CARRY d.o.o. Beograd', pib: '102864104' });
const REFS = [WFC, METRO, STORE, GASTRO];

test('RE-фактура магазина: наш PIB продавца — поставщик', () => {
  const hit = matchSupplier(REFS, {
    supplier: 'Mix Markt 38109 DOO',
    pib: '114851058',
    transcript: 'Фактура RE 47 · PIB 114917301 · Уст.Ид.Бр.: 114851058 · IBAN SK9811000000002944113773',
  });
  assert.equal(hit?.ref.id, 211);
  assert.equal(hit?.via, 'PIB');
});

test('производство в поле продавца — тоже поставщик', () => {
  const hit = matchSupplier(REFS, { supplier: 'Proizvodnja MIX market Gastro', pib: null, transcript: 'RE 12' });
  assert.equal(hit?.ref.id, 220);
  assert.equal(hit?.via, 'названию');
});

test('наш PIB в поле PIB, а продавец внешний — не перебивает внешнего', () => {
  const hit = matchSupplier(REFS, {
    supplier: 'WFC',
    pib: '114917301',
    transcript: 'Dobavljač: WFC DOO BEOGRAD · GLN 8607000460005 · Primalac: MIX MARKT GASTRO PIB 114917301',
  });
  assert.equal(hit?.ref.id, 1);
});

test('наше название в блоке получателя не делает нас поставщиком', () => {
  const hit = matchSupplier(REFS, {
    supplier: null,
    pib: null,
    transcript: 'Primalac: Mix Markt 38109 DOO, Ul.Kralja Milana 21 · Dobavljač: METRO CASH & CARRY d.o.o. Beograd · PIB 114851058',
  });
  assert.equal(hit?.ref.id, 3);
});

test('наши реквизиты из текста без поля продавца — поставщика нет', () => {
  const hit = matchSupplier(REFS, { supplier: '?', pib: null, transcript: 'Mix Markt Gastro, Bulevar Arsenija Čarnojevića 30a, PIB 114917301' });
  assert.equal(hit, null);
});

test('applySupplierMatch оставляет нашего продавца и его PIB', () => {
  const doc = { supplier: 'Mix Markt 38109 DOO', supplierPib: '114851058' };
  const hit = applySupplierMatch(doc, REFS, 'Фактура RE 47 · PIB 114917301');
  assert.equal(hit?.ref.id, 211);
  assert.equal(doc.supplier, 'Mix Markt 38109 DOO');
  assert.equal(doc.supplierPib, '114851058');
});

test('applySupplierMatch чистит наш PIB у внешнего поставщика не из справочника', () => {
  const doc = { supplier: 'Monolith Distribution', supplierPib: '114917301' };
  assert.equal(applySupplierMatch(doc, REFS, 'Primalac: Mix Markt Gastro PIB 114917301'), null);
  assert.equal(doc.supplierPib, null);
  assert.equal(doc.supplier, 'Monolith Distribution');
});
