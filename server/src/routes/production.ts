import { Router } from 'express';
import { tx } from '../db';
import { ApiError, reqInt, wrap } from '../http';
import { accountingAccess } from '../services/accounting-guards';
import { lotDate } from '../services/lot-parts';
import { orderPlan, fingerprint, formulaKey } from '../services/order-version';
import { calculate, confirmOrder, deliveryWindowSql, expiryValidSql, localDaySql, produce, productionCoverage } from '../services/production';
import { allocate, allocations, ship, trace, traceSeries } from '../services/dispatch';
import { finishedExpiry, finishedStock, finishedStockCard, finishedStockReport } from '../services/finished-stock';
import { runFinishedExpiryCheck } from '../services/finished-expiry-notifier';
import {
  approveCentralCount, centralCountById, centralCounts, centralHold, centralRelease,
  centralWriteoff, movements, startCentralCount, submitCentralCount,
} from '../services/finished-movements';

export const productionRouter = Router();
const read = accountingAccess('read');
const work = accountingAccess('delivery');
const approve = accountingAccess('approveLoss');

productionRouter.get('/',read,wrap(async (req,res)=>{
  const date = lotDate(req.query.date);
  if (!date) throw new ApiError(400,'Выберите дату доставки');
  const rows = await tx(async c=>(await c.query(`select o.id,o.store_id as "storeId",s.name,
    exists(select 1 from pilot_order_versions v where v.order_id=o.id and v.confirmed) confirmed,
    exists(select 1 from order_documents d where d.store_id=o.store_id and d.delivery_date=o.delivery_date) issued,
    exists(select 1 from store_delivery_writeoffs w where w.delivery_date=o.delivery_date
      and (w.store_id is null or w.store_id=o.store_id)) posted
    from store_orders o join stores s on o.store_id=s.id where o.delivery_date=$1 order by s.code,o.id`,[date])).rows);
  res.json(rows);
}));

productionRouter.get('/order',read,wrap(async(req,res)=>{
  const id = reqInt(req.query,'orderId');
  res.json(await tx(async c=>{
    await c.query('set transaction isolation level repeatable read read only');
    const p = await orderPlan(c,id);
    const allocation = await allocations(c,p);
    const coverage = await productionCoverage(c,p);
    const {rows:history} = await c.query(`select v.revision,v.source,v.created_at as "createdAt",v.source_data as cells,
        v.lines, v.confirmed, u.login from pilot_order_versions v left join users u on v.actor_id=u.id
        where v.order_id=$1 order by v.revision desc`,[id]);
    const compatible = p.lines.flatMap(l=>l.recipe!.cards.map(card=>formulaKey(l,card.id===l.nodeId ? null : card.id)));
    const {rows:batches} = await c.query(`select b.id,b.sku_id as "skuId",b.product_id as "productId",
      b.qty::float8,b.remaining::float8,b.reserved::float8,b.frozen::float8 as frozen,b.held,b.cost::float8,b.produced_on::text as "producedOn",
      b.expires_on::text as "expiresOn",v.order_id as "orderId",b.location_code as location,
      (b.facts->>'waste')::float8 waste,b.facts->>'unit' as unit,
      case when b.location_code<>'central' or b.held then 0
           when b.sku_id is null and b.produced_on<=${localDaySql} and ${expiryValidSql('b', localDaySql)} then b.remaining-b.reserved-b.frozen
           when b.sku_id is not null and ${deliveryWindowSql('$3')} then b.remaining-b.reserved-b.frozen
           else 0 end::float8 as available,
      coalesce((select sum(in_transit) from pilot_store_balances where batch_id=b.id),0)::int transit
      from pilot_batches b join pilot_order_versions v on v.id=b.version_id
      where v.order_id=$1 or (b.remaining>0 and b.formula_key=any($2::text[]))
      order by b.expires_on,b.id`,[p.id,compatible,p.date]);
    return {...p,version:{заказ:fingerprint(p)},cargoVersion:{комплектация:fingerprint(allocation)},history,batches,allocations:allocation,
      lines:p.lines.map(l=>{
        const items=allocation.filter(a=>a.skuId===l.packagingId);
        const shipped=items.filter(a=>a.state==='transit').reduce((s,a)=>s+a.qty,0);
        const toProduce = allocation.some(a=>a.state==='transit') ? 0 :
          Math.max(0,l.packQty-(coverage.get(l.packagingId) ?? 0));
        return {...l,shipped,toProduce,outstanding:l.packQty-shipped,unreserved:l.packQty-items.reduce((s,a)=>s+a.qty,0)};
      })};
  }));
}));

productionRouter.get('/trace',read,wrap(async(req,res)=>{
  const kinds = ['lotId','batchId','seriesLotId'].filter(k=>req.query[k]!=null);
  if (kinds.length!==1) throw new ApiError(400,'Выберите одну партию или серию');
  const id = reqInt(req.query,kinds[0]);
  if (!Number.isSafeInteger(id) || id<=0) throw new ApiError(400,'Неверный номер партии');
  res.json(await tx(async c=>{
    await c.query('set transaction isolation level repeatable read read only');
    if (kinds[0]==='seriesLotId') return traceSeries(c,id);
    return kinds[0]==='lotId' ? trace(c,[id],null) : trace(c,null,id);
  }));
}));

productionRouter.post('/preview',read,wrap(async(req,res)=>{
  res.json(await tx(async c=>{
    await c.query('set transaction isolation level repeatable read read only');
    return calculate(c,await orderPlan(c,reqInt(req.body,'orderId')),req.body);
  }));
}));
productionRouter.post('/confirm',work,wrap(async(req,res)=>{res.json(await confirmOrder(req.body,req.user!));}));
productionRouter.post('/produce',work,wrap(async(req,res)=>{res.json(await produce(req.body,req.user!));}));
productionRouter.post('/allocate',accountingAccess(b=>['hold','releaseHold'].includes(String(b.action).trim())?'approveLoss':'delivery'),
  wrap(async(req,res)=>{res.json(await allocate(req.body,req.user!));}));
productionRouter.post('/ship',work,wrap(async(req,res)=>{res.json(await ship(req.body,req.user!));}));

// Реестр склада готовой продукции: только чтение, доступен офису и администратору.
productionRouter.get('/stock',read,wrap(async(req,res)=>{
  res.json(await finishedStock(req.query));
}));

productionRouter.get('/stock/expiry',read,wrap(async(req,res)=>{
  res.json(await finishedExpiry(req.query.limit));
}));

// Отчёт по срокам, движениям и потерям готовой продукции за период.
productionRouter.get('/stock/report',read,wrap(async(req,res)=>{
  res.json(await finishedStockReport(req.query));
}));

// Ручной запуск проверки сроков и карантина: уведомления офиса без дублей.
productionRouter.post('/stock/notify',work,wrap(async(_req,res)=>{
  res.json(await runFinishedExpiryCheck());
}));

// Журнал движений партий готовой продукции: фильтры по партии, виду, складу,
// точке, названию и местным датам; лимит по умолчанию 200, не больше 500.
productionRouter.get('/movements',read,wrap(async(req,res)=>{
  res.json(await movements(req.query));
}));

// Операции центрального склада: карантин оформляет офис или администратор,
// снятие и списание — только администратор.
productionRouter.post('/stock/hold',work,wrap(async(req,res)=>{
  res.json(await centralHold(req.body ?? {},req.user!));
}));
productionRouter.post('/stock/release',approve,wrap(async(req,res)=>{
  res.json(await centralRelease(req.body ?? {},req.user!));
}));
productionRouter.post('/stock/writeoff',approve,wrap(async(req,res)=>{
  res.json(await centralWriteoff(req.body ?? {},req.user!));
}));

// Слепой пересчёт центрального склада. Объявлено до /stock/:batchId.
productionRouter.get('/stock/counts',read,wrap(async(req,res)=>{
  res.json(await centralCounts(req.user!));
}));
productionRouter.get('/stock/counts/:id',read,wrap(async(req,res)=>{
  res.json(await centralCountById(req.user!,reqInt(req.params,'id')));
}));
productionRouter.post('/stock/counts',work,wrap(async(req,res)=>{
  res.json(await startCentralCount(req.body ?? {},req.user!));
}));
productionRouter.post('/stock/counts/submit',work,wrap(async(req,res)=>{
  res.json(await submitCentralCount(req.body ?? {},req.user!));
}));
productionRouter.post('/stock/counts/approve',approve,wrap(async(req,res)=>{
  res.json(await approveCentralCount(req.body ?? {},req.user!));
}));

// Объявлен после /stock/expiry. Неверный номер партии — 404, а не 400.
productionRouter.get('/stock/:batchId',read,wrap(async(req,res)=>{
  const raw = req.params.batchId;
  const id = /^\d+$/.test(raw) ? Number(raw) : NaN;
  if (!Number.isSafeInteger(id) || id <= 0 || id > 2147483647) throw new ApiError(404,'Партия не найдена');
  res.json(await finishedStockCard(id,req.query.storeId));
}));
