/**
 * Интеграционные тесты каталога для заказа магазина.
 *
 * Идут на отдельной временной базе (mixmarkt_test_catalog_<pid>): данные CRM
 * не затрагиваются. Каталог обязан строиться по новой модели
 * products + product_skus, а не по удалённым prod_packagings/prod_nodes.
 */
import { after, before, beforeEach, test } from 'node:test';
import assert from 'node:assert/strict';
import { Client } from 'pg';
import '../src/config'; // загружает server/.env до подключения к базе

const TEST_DB = `mixmarkt_test_catalog_${process.pid}`;
const conn = {
  host: process.env.PGHOST ?? 'localhost',
  port: Number(process.env.PGPORT ?? 5432),
  user: process.env.PGUSER ?? 'postgres',
  password: process.env.PGPASSWORD ?? 'postgres',
};

let admin: Client;
let pool: typeof import('../src/db').pool;
let catalog: typeof import('../src/services/store-catalog');

const makeSkus = async (): Promise<{ active: number; archived: number; inactive: number }> => {
  const { rows: u } = await pool.query<{ id: number }>(
    "insert into units (code, name, dimension) values ('г', 'грамм', 'mass') returning id"
  );
  const { rows: c } = await pool.query<{ id: number }>(
    "insert into product_catalogs (name, position) values ('Супы', 1) returning id"
  );
  const { rows: p } = await pool.query<{ id: number }>(
    `insert into products (name, name_en, name_sr, unit_id, portion_qty, catalog_id, description)
     values ('Борщ', 'Borscht', 'Boršč', $1, 5000, $2, 'демо') returning id`,
    [u[0].id, c[0].id]
  );
  const sku = async (name: string, active: boolean, archived: boolean): Promise<number> => {
    const { rows } = await pool.query<{ id: number }>(
      `insert into product_skus (product_id, name, qty_base, price, issue_type, is_active, archived)
       values ($1, $2, 400, 100, 'package', $3, $4) returning id`,
      [p[0].id, name, active, archived]
    );
    return rows[0].id;
  };
  return {
    active: await sku('400 г', true, false),
    archived: await sku('Архив', true, true),
    inactive: await sku('Снят', false, false),
  };
};

before(async () => {
  admin = new Client({ ...conn, database: 'postgres' });
  await admin.connect();
  await admin.query(`drop database if exists ${TEST_DB} with (force)`);
  await admin.query(`create database ${TEST_DB}`);

  process.env.PGDATABASE = TEST_DB;
  ({ pool } = await import('../src/db'));
  catalog = await import('../src/services/store-catalog');

  // Только то, что нужно каталогу; полная схема CRM не требуется.
  await pool.query(`
    create table units (
      id serial primary key,
      code text not null unique,
      name text not null default '',
      dimension text not null default 'mass'
    );
    create table product_catalogs (
      id serial primary key,
      name text not null default '',
      position int not null default 0,
      icon text default null,
      color text default null
    );
    create table products (
      id serial primary key,
      name text not null,
      name_en text not null default '',
      name_sr text not null default '',
      unit_id int references units(id),
      portion_qty numeric not null default 0,
      catalog_id int references product_catalogs(id),
      description text not null default ''
    );
    create table product_skus (
      id serial primary key,
      product_id int not null references products(id),
      name text not null default '',
      qty_base numeric not null default 0,
      price numeric not null default 0,
      price_basis text not null default 'unit',
      cost_price numeric not null default 0,
      issue_type text not null default 'package',
      is_active boolean not null default true,
      archived boolean not null default false
    );
  `);
});

after(async () => {
  await pool.end();
  await admin.query(`drop database if exists ${TEST_DB} with (force)`);
  await admin.end();
});

beforeEach(async () => {
  await pool.query('truncate product_skus, products, product_catalogs, units restart identity cascade');
});

test('каталог отдаёт только активные фасовки новой модели', async () => {
  const ids = await makeSkus();

  const rows = await catalog.storeOrderCatalog();

  assert.equal(rows.length, 1);
  const row = rows[0];
  assert.equal(row.id, ids.active);
  assert.equal(row.note, 'демо');
  assert.equal(row.qtyBase, 400);
  assert.equal(row.unitCode, 'г');
  assert.equal(row.minOrder, 1);
  assert.equal(row.catalogName, 'Супы');
  assert.equal(row.name, 'Борщ · 400 г');
  assert.equal(row.nameEn, 'Borscht · 400 г');
});

test('сохранение заказа принимает активную фасовку', async () => {
  const ids = await makeSkus();
  await assert.doesNotReject(() => catalog.ensureOrderableSkus([ids.active]));
});

test('сохранение заказа отклоняет архивную и снятую фасовку', async () => {
  const ids = await makeSkus();
  await assert.rejects(
    () => catalog.ensureOrderableSkus([ids.archived]),
    (e: unknown) => (e as { status?: number }).status === 400
  );
  await assert.rejects(
    () => catalog.ensureOrderableSkus([ids.inactive]),
    (e: unknown) => (e as { status?: number }).status === 400
  );
});
