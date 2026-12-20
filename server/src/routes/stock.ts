import { config } from '../config';
import { accountingAccess } from '../services/accounting-guards';
import { Router } from 'express';
import { pool, tx } from '../db';
import { closeCount, lotAct, lotLedger, startCount } from '../services/lot-ledger';
import { ApiError, reqInt, reqNum, reqStr, wrap } from '../http';
import { applyMovement } from '../services/stock';
import { auditTx } from '../services/audit';
import { nearExpiryRows } from '../services/stock-expiry';

export const stockRouter = Router();

if (config.batch) {
  stockRouter.get('/lots', accountingAccess('read'), wrap(async (req,res) => {
    res.json(await lotLedger(reqInt(req.query,'productId')));
  }));
  stockRouter.post('/counts', accountingAccess('count'), wrap(async (req,res) => {
    res.json(await startCount(req.body ?? {}, req.user!));
  }));
  stockRouter.post('/opening', accountingAccess('count'), wrap(async (req,res) => {
    res.json(await closeCount(req.body ?? {}, req.user!));
  }));
  stockRouter.post('/lot-acts', accountingAccess('approveLoss'), wrap(async (req,res) => {
    res.json(await lotAct(req.body ?? {}, req.user!));
  }));
}

/** Остатки склада (присоединяем имя/единицу/порог). */
stockRouter.get(
  '/',
  wrap(async (_req, res) => {
    const { rows } = await pool.query(`
      select s.product_id as "productId", p.name,
             p.category_id as "categoryId", pc.name as "categoryName",
             u.code as "unitCode",
             s.qty::float8 as qty, s.avg_cost::float8 as "avgCost",
             p.min_stock::float8 as "minStock",
             (s.qty < p.min_stock) as low,
             (s.qty - coalesce((select sum(l.qty_left) from stock_lots l
               where l.product_id=s.product_id and l.status='active'),0))::float8 as uncovered,
             exists(select 1 from stock_lots l where l.product_id=s.product_id and l.status='active') as "hasLots"
        from stock s
        join materials p on p.id = s.product_id
        join material_categories pc on pc.id = p.category_id
        join units u on u.id = p.unit_id
       where p.active
       order by pc.position, pc.name, p.name`);
    res.json(rows);
  })
);

/** Сроки партий и остатки к проверке. */
stockRouter.get(
  '/near-expiry',
  wrap(async (req, res) => {
    const limit = Math.min(500, Number(req.query.limit) || 200);
    res.json(await nearExpiryRows(limit));
  })
);

/** Журнал движений: фильтры по продукту, типу, периоду. */
stockRouter.get(
  '/movements',
  wrap(async (req, res) => {
    const where: string[] = [];
    const params: unknown[] = [];
    if (req.query.lotId) {
      where.push(`m.lot_id = $${params.length + 1}`);
      params.push(reqInt(req.query,'lotId'));
    }
    if (req.query.productId) {
      where.push(`m.product_id = $${params.length + 1}`);
      params.push(reqNum(req.query as Record<string, unknown>, 'productId'));
    }
    if (req.query.type) {
      where.push(`m.type = $${params.length + 1}`);
      params.push(reqStr(req.query as Record<string, unknown>, 'type'));
    }
    // поиск по названию позиции: сюда приходят из «истории» остатков и с панели
    if (typeof req.query.q === 'string' && req.query.q.trim()) {
      where.push(`lower(p.name) like '%' || $${params.length + 1} || '%'`);
      params.push(req.query.q.trim().toLowerCase());
    }
    if (req.query.from) {
      where.push(`m.created_at >= ($${params.length + 1}::date::timestamp at time zone 'Europe/Belgrade')`);
      params.push(String(req.query.from));
    }
    if (req.query.to) {
      where.push(`m.created_at < (($${params.length + 1}::date + 1)::timestamp at time zone 'Europe/Belgrade')`);
      params.push(String(req.query.to));
    }
    // по умолчанию 200 — панель показывает последние операции и просит ровно столько
    const limit = Math.min(Number(req.query.limit ?? 200) || 200, 1000);
    params.push(limit);
    const { rows } = await pool.query(
      `select m.id, m.product_id as "productId", p.name as "productName", u.code as "unitCode",
              m.type, m.qty::float8 as qty, m.unit_cost::float8 as "unitCost",
              m.lot_id::float8 as "lotId", m.doc_type as "docType", m.doc_id as "docId", m.comment,
              m.user_login as "userLogin",
              coalesce(nullif(btrim(mu.full_name), ''), m.user_login) as "userName",
              to_char(m.created_at at time zone 'Europe/Belgrade', 'YYYY-MM-DD HH24:MI') as created_at
         from movements m
         join materials p on p.id = m.product_id
         join units u on u.id = p.unit_id
         left join users mu on mu.id = m.user_id
        ${where.length ? 'where ' + where.join(' and ') : ''}
        order by m.id desc limit $${params.length}`,
      params
    );
    res.json(rows);
  })
);

/** Ручная корректировка (инвентаризация): delta в базовых единицах (со знаком). */
stockRouter.post(
  '/adjustments',
  accountingAccess('count'),
  wrap(async (req, res) => {
    const productId = reqNum(req.body, 'productId');
    const delta = reqNum(req.body, 'delta');
    const comment = typeof req.body.comment === 'string' ? req.body.comment : '';
    if (delta === 0) throw new ApiError(400, 'Delta не может быть 0');
    if (config.batch && !comment.trim()) throw new ApiError(400, 'Укажите причину корректировки');
    await tx(async (client) => {
      if (config.batch) await client.query('select id from materials where id=$1 for share', [productId]);
      const { rows: [old] } = await client.query('select qty::float8 as qty, avg_cost::float8 cost from stock where product_id=$1 for update', [productId]);
      if (config.batch) {
        const { rows: [lots] } = await client.query(
          "select count(*)::int n, coalesce(sum(qty_left),0)::float8 qty from stock_lots where product_id=$1 and status='active'",
          [productId]);
        if (req.body.expectedQty != null && reqNum(req.body, 'expectedQty') !== (old?.qty ?? 0)) {
          throw new ApiError(409, 'Остаток изменился после начала пересчёта. Обновите данные');
        }
        if (delta > 0 && !(old?.cost > 0)) throw new ApiError(409, 'Нет учётной цены. Оформите приход для этого материала');
        if (lots.n) {
          throw new ApiError(409, `Корректировка без партии запрещена. Расхождение с партиями ${(old?.qty ?? 0) - lots.qty}. Откройте сверку склада`);
        }
      }
      await applyMovement(client, {
        productId,
        type: 'adjustment',
        delta,
        unitCost: config.batch ? old?.cost : undefined,
        docType: 'manual',
        comment: comment || 'ручная корректировка',
        actor: req.user,
      });
      const { rows } = await client.query('select name from materials where id = $1', [productId]);
      await auditTx(client, req.user, {
        action: 'adjust',
        entity: 'stock',
        entityId: productId,
        title: `Склад: «${rows[0]?.name ?? '#' + productId}»`,
        details: { before: old?.qty ?? 0, after: (old?.qty ?? 0) + delta, delta, comment: comment || 'ручная корректировка' },
      });
    });
    res.json({ ok: true });
  })
);
