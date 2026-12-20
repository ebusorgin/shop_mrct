import { mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import PDFDocument from 'pdfkit';
import { config } from './config';
import { pool, tx } from './db';
import { initDb } from './init-db';
import { hashPassword } from './services/auth';
import { ingestWaybill } from './routes/waybills';

const accounts = [
  ['admin', 'Администратор стенда', null],
  ['office', 'Учебный склад', null],
  ['north', 'Продавец Север', 901],
  ['south', 'Продавец Юг', 902],
] as const;

function sampleInvoice(): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const doc = new PDFDocument({ size: 'A5' });
    const chunks: Buffer[] = [];
    doc.on('data', b => chunks.push(b));
    doc.on('error', reject);
    doc.on('end', () => resolve(Buffer.concat(chunks)));
    doc.fontSize(18).text('TEST / PILOT-001').moveDown().fontSize(12)
      .text('Training receipt. No commercial value.').moveDown()
      .text('Cabbage   10,000 g x 0.08 RSD = 800 RSD')
      .text('Carrots       5,000 g x 0.06 RSD = 300 RSD').moveDown()
      .text('Total net: 1,100 RSD');
    doc.end();
  });
}

export async function seedPilot(): Promise<boolean> {
  if (!config.pilot) throw new Error('Учебные данные разрешены только в MIX_ENV=pilot');
  await initDb();
  return tx(async c => {
    const marker = await c.query(
      "insert into app_migrations(name) values ('pilot-example-v1') on conflict do nothing returning name"
    );
    if (!marker.rowCount) return false;
    await c.query(`insert into stores(id, code, name, position) values
      (901, 'TEST-901', 'Учебный Север', 1), (902, 'TEST-902', 'Учебный Юг', 2)`);
    for (const [role, name, store] of accounts) {
      const password = process.env[`PILOT_${role.toUpperCase()}_PASSWORD`];
      if (!password || password.length < 16) throw new Error(`Не задан пароль для pilot-${role}`);
      await c.query(
        'insert into users(login, full_name, password_hash, is_admin, store_id) values ($1,$2,$3,$4,$5)',
        [`pilot-${role}`, name, hashPassword(password), role === 'admin', store]
      );
    }
    const { rows: [unit] } = await c.query("select id from units where code='г'");
    const { rows: [category] } = await c.query("insert into material_categories(name) values ('овощи') returning id");
    const { rows: [dates] } = await c.query(
      'select current_date::text as today, (current_date + 3)::text as soon, (current_date + 7)::text as later'
    );
    const material = async (name: string, days: number) => {
      const { rows } = await c.query(
        `insert into materials(name, category_id, unit_id, g_per_pcs, shelf_life_days)
         values ($1,$2,$3,500,$4) returning id`, [name, category.id, unit.id, days]
      );
      return rows[0].id;
    };
    const cabbage = await material('Капуста', 7);
    const carrots = await material('Морковь', 3);
    const fileName = 'PILOT-001.pdf';
    const fileData = await sampleInvoice();
    await c.query("insert into suppliers(code,name) values ('pilot', 'Учебная ферма')");
    await ingestWaybill(c, {
      number: 'PILOT-001', supplier: 'Учебная ферма', docDate: dates.today,
      fileName, storedFile: fileName, fileMime: 'application/pdf', fileData, docTotalNet: 1100,
    }, [
      { productId: cabbage, qty: 10000, unitId: unit.id, price: 0.08, supplierBatch: 'C-01', expiresOn: dates.later },
      { productId: carrots, qty: 5000, unitId: unit.id, price: 0.06, supplierBatch: 'M-01', expiresOn: dates.soon },
    ]);
    const recipe = async (name: string, catalog: string) => {
      const { rows } = await c.query(
        `insert into products(name, unit_id, portion_qty, catalog_id, labor_hours)
         values ($1,$2,1000,(select id from product_catalogs where name=$3),0.06) returning id`,
        [name, unit.id, catalog]
      );
      return rows[0].id;
    };
    const prep = await recipe('Шинкованная капуста', 'заготовки');
    const salad = await recipe('Салат с морковью', 'салаты');
    await c.query(`insert into product_nodes(product_id, material_id, sub_product_id, qty)
      values ($1,$2,null,1000), ($3,null,$1,800), ($3,$4,null,200)`, [prep, cabbage, salad, carrots]);
    await c.query('insert into delivery_schedule(delivery_date) values (current_date + 4)');
    for (const size of [450, 1000]) {
      const { rows: [sku] } = await c.query(
        `insert into product_skus(product_id, qty_base, price, price_basis, issue_type)
         values ($1,$2,$3,$4,'package') returning id`,
        [salad, size, size === 450 ? 150 : 300, size === 450 ? 'portion' : 'unit']
      );
      const packs = await c.query(
        `update packages set qty = 20, avg_cost = 5 where name in ($1,$2) returning id`,
        [`банка ${size}г`, `крышка к банке ${size}г`]
      );
      if (packs.rowCount !== 2) throw new Error('Нет комплекта тары');
      for (const pack of packs.rows) {
        await c.query("insert into package_movements(package_id,type,qty,unit_cost) values ($1,'receipt',20,5)", [pack.id]);
        await c.query('insert into product_sku_packages(sku_id,package_id) values ($1,$2)', [sku.id, pack.id]);
      }
      const { rows: [order] } = await c.query(
        'insert into store_orders(store_id, delivery_date) values ($1,current_date + 4) returning id',
        [size === 450 ? 901 : 902]
      );
      await c.query('insert into store_order_items(order_id, packaging_id, qty) values ($1,$2,2)', [order.id, sku.id]);
    }
    await mkdir(config.uploadsDir, { recursive: true });
    await writeFile(join(config.uploadsDir, fileName), fileData, { mode: 0o600 });
    return true;
  });
}

if (require.main === module) {
  seedPilot().then(added => console.log(added ? 'Учебные данные созданы' : 'Учебные данные уже созданы'))
    .catch(e => { console.error(e); process.exitCode = 1; })
    .finally(() => pool.end());
}
