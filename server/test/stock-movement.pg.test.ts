/**
 * Складская арифметика: средневзвешенная себестоимость должна считаться
 * в numeric (десятично), а не в double, иначе копятся хвосты вида 0.15000000000000002.
 */
import { after, before, beforeEach, test } from 'node:test';
import assert from 'node:assert/strict';
import { Client } from 'pg';
import '../src/config';

const TEST_DB = `mixmarkt_test_stock_${process.pid}`;
const conn = {
  host: process.env.PGHOST ?? 'localhost',
  port: Number(process.env.PGPORT ?? 5432),
  user: process.env.PGUSER ?? 'postgres',
  password: process.env.PGPASSWORD ?? 'postgres',
};

let admin: Client;
let pool: typeof import('../src/db').pool;
let stock: typeof import('../src/services/stock');

before(async () => {
  admin = new Client({ ...conn, database: 'postgres' });
  await admin.connect();
  await admin.query(`drop database if exists ${TEST_DB} with (force)`);
  await admin.query(`create database ${TEST_DB}`);

  process.env.PGDATABASE = TEST_DB;
  ({ pool } = await import('../src/db'));
  stock = await import('../src/services/stock');

  await pool.query(`
    create table materials (id int primary key, name text not null);
    create table stock (product_id int primary key, qty numeric not null default 0, avg_cost numeric not null default 0, updated_at timestamptz default now());
    create table movements (
      id bigserial primary key, product_id int not null, type text not null, qty numeric not null,
      unit_cost numeric not null default 0, doc_type text, doc_id int, comment text,
      user_id int, user_login text, lot_id int, created_at timestamptz default now()
    );
  `);
});

after(async () => {
  await pool.end();
  await admin.query(`drop database if exists ${TEST_DB} with (force)`);
  await admin.end();
});

beforeEach(async () => {
  await pool.query('truncate movements, stock, materials restart identity cascade');
  await pool.query("insert into materials (id, name) values (1, 'Сырьё')");
});

test('средневзвешенная себестоимость считается без float-хвостов', async () => {
  const client = await pool.connect();
  try {
    await stock.applyMovement(client, { productId: 1, type: 'receipt', delta: 1, unitCost: 0.1 });
    await stock.applyMovement(client, { productId: 1, type: 'receipt', delta: 1, unitCost: 0.2 });
  } finally {
    client.release();
  }

  const { rows } = await pool.query<{ qty: string; avg: string }>(
    'select qty::text as qty, avg_cost::text as avg from stock where product_id = 1'
  );
  assert.equal(rows[0].qty, '2');
  assert.equal(Number(rows[0].avg), 0.15);
});

test('списание не меняет среднюю себестоимость и пишет движение', async () => {
  const client = await pool.connect();
  try {
    await stock.applyMovement(client, { productId: 1, type: 'receipt', delta: 10, unitCost: 3.333333 });
    await stock.applyMovement(client, { productId: 1, type: 'writeoff', delta: -4 });
  } finally {
    client.release();
  }

  const { rows } = await pool.query<{ qty: string; avg: string }>(
    'select qty::text as qty, avg_cost::text as avg from stock where product_id = 1'
  );
  assert.equal(rows[0].qty, '6');
  assert.equal(Number(rows[0].avg), 3.333333);

  const { rows: moves } = await pool.query<{ c: number }>(
    "select count(*)::int as c from movements where product_id = 1"
  );
  assert.equal(moves[0].c, 2);
});
