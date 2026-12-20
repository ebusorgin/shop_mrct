import type { PoolClient } from 'pg';
import { tx } from '../db';
import { ApiError, reqInt, reqNum, reqStr } from '../http';
import { assertOpenOrder, lockDeliveryDate } from './accounting-guards';
import type { AuthUser } from './auth';
import { auditTx } from './audit';
import { lotDate } from './lot-parts';
import { fingerprint, formulaKey, orderPlan, recordOrderVersion, type Plan, type Card } from './order-version';
import { applyPackageMovement } from './package-stock';
import { fifoPreview, writeoffFifo } from './stock';
import { recordMovement } from './finished-movements';
import { finishedExpirySettings } from './settings';

export type Input = Record<string,unknown>;
const precise = (n:number)=>Number(n.toFixed(9));
export function positive(n:number,whole=false) {
  if (!Number.isFinite(n) || n<=0 || (whole && !Number.isSafeInteger(n)))
    throw new ApiError(400,whole ? 'Нужно целое положительное количество упаковок' : 'Укажите положительное количество');
  return n;
}

export function checkVersion(expected:unknown, actual:Record<string,string>, current:unknown) {
  const before = expected as Record<string,string> | undefined;
  const changed = Object.keys(actual).filter(k=>before?.[k]!==actual[k]);
  if (changed.length) throw new ApiError(409,'Изменились данные ('+changed.join(', ')+'). Обновите расчёт и сверьте изменения',
    {changed,current});
}

export function command(input:Input,actor:AuthUser,op:string,run:(c:PoolClient,p:Plan)=>Promise<object>) {
  const key = reqStr(input,'key');
  if (!/^[a-zA-Z0-9_.:-]{8,128}$/.test(key)) throw new ApiError(400,'Неверный ключ операции');
  const orderId = reqInt(input,'orderId');
  const request = {input,op,actor:actor.id};
  return tx(async c=>{
    await c.query('select pg_advisory_xact_lock(71005,hashtext($1))',[key]);
    const {rows:[old]} = await c.query('select request=$2::jsonb same,result from pilot_production_commands where command_key=$1',[key,request]);
    if (old) {
      if (!old.same) throw new ApiError(409,'Ключ использован для другой операции');
      return old.result;
    }
    const {rows:[o]} = await c.query('select delivery_date::text as date from store_orders where id=$1',[orderId]);
    if (!o) throw new ApiError(404,'Заказ не найден');
    await lockDeliveryDate(c,o.date);
    if (op==='confirm') await c.query('select pg_advisory_xact_lock(71004,1)');
    await c.query('select 1 from store_orders where id=$1 for update',[orderId]);
    const plan = await orderPlan(c,orderId);
    if (op!=='confirm' && !plan.confirmed) throw new ApiError(409,'Сначала подтвердите заказ');
    const result = await run(c,plan);
    await c.query('insert into pilot_production_commands(command_key,request,result) values($1,$2,$3)',[key,request,result]);
    await auditTx(c,actor,{action:op==='confirm'?'approve':'post',entity:'store_order',entityId:orderId,
      title:'Производство · заказ №'+orderId+' · '+op, details:{...request,result}});
    return result;
  });
}

export function confirmOrder(input:Input,actor:AuthUser) {
  return command(input,actor,'confirm',async (c,p)=>{
    await assertOpenOrder(c,p.date,p.storeId);
    if (!p.lines.length) throw new ApiError(409,'Пустой заказ нельзя подтвердить');
    checkVersion(input.version,{заказ:fingerprint(p)},p);
    const loose = p.lines.filter(l=>!l.recipe!.packages.length).map(l=>l.packagingId);
    const accepted = input.withoutPackaging ?? [];
    if (!Array.isArray(accepted) || accepted.length!==loose.length || loose.some(id=>!accepted.includes(id)))
      throw new ApiError(409,'Проверьте комплект тары или явно подтвердите отпуск без тары для каждой фасовки');
    return (await recordOrderVersion(c,p.id,'confirm',actor,[],p))!;
  });
}

function demand(cards:Card[],root:number,amount:number,use:number[]) {
  const raw = new Map<number,number>(), prep = new Map<number,number>();
  function expand(id:number,qty:number) {
    const card = cards.find(p=>p.id===id);
    if (!card || !(card.output>0)) throw new ApiError(409,'Нет версии техкарты');
    for (const n of card.nodes) {
      const gross = qty/card.output*n.qty/(1-n.loss/100);
      if (n.material) raw.set(n.material,(raw.get(n.material) ?? 0)+gross);
      else if (n.prep && use.includes(n.prep)) prep.set(n.prep,(prep.get(n.prep) ?? 0)+gross);
      else expand(n.prep!,gross);
    }
  }
  expand(root,amount);
  if (use.some(id=>!prep.has(id))) throw new ApiError(400,'Выбранный полуфабрикат не входит в расход этой карты');
  return {raw,prep};
}

function overrides(value:unknown,allowed:number[]) {
  const map = new Map<number,number>();
  if (value==null) return map;
  if (!Array.isArray(value)) throw new ApiError(400,'Неверный список фактических количеств');
  for (const v of value) {
    if (!v || !allowed.includes(v.id) || map.has(v.id)) throw new ApiError(400,'Лишняя или повторная строка расхода');
    map.set(v.id,positive(reqNum(v,'qty')));
  }
  return map;
}

// Проверяем и дату документа, и фактический день операции в Белграде.
// clock_timestamp учитывает ожидание блокировок при смене суток.
export const localDaySql = "(clock_timestamp() at time zone 'Europe/Belgrade')::date";

// Настройки сроков из app_settings читаются прямо в SQL с безопасными значениями
// по умолчанию: представления и выражения доступности работают и без строки настроек.
export function expiryInclusiveSql(): string {
  return `coalesce((select case when jsonb_typeof(value->'expiryDateInclusive')='boolean'
      then (value->>'expiryDateInclusive')::boolean end
    from app_settings where key='finished_expiry'), false)`;
}
export function expiryMinShelfDaysSql(): string {
  return `coalesce((select case when jsonb_typeof(value->'minShelfDaysOnShip')='number'
      and (value->>'minShelfDaysOnShip') ~ '^[0-9]+(\\.0+)?$'
      and (value->>'minShelfDaysOnShip')::numeric <= 365
      then (value->>'minShelfDaysOnShip')::numeric::int end
    from app_settings where key='finished_expiry'), 0)`;
}
export function expiryWarningDaysSql(): string {
  return `coalesce((select case when jsonb_typeof(value->'warningDays')='number'
      and (value->>'warningDays') ~ '^[0-9]+(\\.0+)?$'
      and (value->>'warningDays')::numeric <= 30
      then (value->>'warningDays')::numeric::int end
    from app_settings where key='finished_expiry'), 3)`;
}
/** Партия годна в указанный день: с inclusivity день окончания срока тоже годен. */
export function expiryValidSql(alias: string, daySql: string): string {
  return `(${alias}.expires_on > ${daySql}
      or (${expiryInclusiveSql()} and ${alias}.expires_on = ${daySql}))`;
}
export function deliveryWindowSql(date:'$2'|'$3') {
  const day = `greatest(${date}::date,${localDaySql})`;
  return `b.produced_on<=least(${date}::date,${localDaySql})
      and (b.expires_on>${day} or (${expiryInclusiveSql()} and b.expires_on=${day}))
      and b.expires_on>=(${date}::date+${expiryMinShelfDaysSql()})`;
}

/** Годна ли дата окончания срока в указанный день по текущему правилу включительности. */
export function expiryValidOn(expiresOn: string, day: string, inclusive: boolean): boolean {
  return inclusive ? expiresOn >= day : expiresOn > day;
}
/** Календарная дата ± дни без часового пояса. */
export function shiftDay(date: string, days: number): string {
  const [year, month, day] = date.split('-').map(Number);
  const utc = new Date(0);
  utc.setUTCFullYear(year, month - 1, day + days);
  return utc.toISOString().slice(0, 10);
}

// Собственная партия покрывает заказ до фактической отгрузки другой точке.
// Временный резерв и карантин сами по себе не дают повода списывать сырьё повторно.
// Для чужой партии учитываем только количество, закреплённое за этим заказом.
export async function productionCoverage(c:PoolClient,p:Plan) {
  const covered = new Map<number,number>();
  if (!p.confirmed) return covered;
  const {rows} = await c.query<{sku_id:number; qty:number}>(`
    select sku_id,sum(qty)::int qty from (
      select b.sku_id,(b.remaining-b.frozen) as qty from pilot_batches b
      where b.version_id=$1 and b.sku_id is not null and b.remaining>0 and ${deliveryWindowSql('$2')}
      union all
      select b.sku_id,a.qty from pilot_allocations a join pilot_batches b on b.id=a.batch_id
      where a.version_id=$1 and b.version_id<>$1 and a.state in ('reserved','picked','loaded')
        and ${deliveryWindowSql('$2')}
    ) parts group by sku_id`,[p.versionId,p.date]);
  for (const row of rows) covered.set(row.sku_id,row.qty);
  return covered;
}

export async function calculate(c:PoolClient,p:Plan,input:Input,lock=false) {
  if (!p.confirmed) throw new ApiError(409,'Сначала подтвердите заказ');
  const skuId = reqInt(input,'skuId');
  const line = p.lines.find(l=>l.packagingId===skuId);
  if (!line?.recipe) throw new ApiError(404,'Нет такой фасовки в подтверждённом заказе');
  const cards = line.recipe.cards;
  const semi = input.prepId==null ? null : reqInt(input,'prepId');
  if (semi!=null && (!cards.some(x=>x.id===semi) || semi===line.nodeId)) throw new ApiError(400,'Неизвестная заготовка');
  const product = semi ?? line.nodeId;
  const planned = positive(reqNum(input,'planned'),!semi);
  const output = positive(reqNum(input,'output'),!semi);
  const {rows:[day]} = await c.query(`select ${localDaySql}::text today,
      exists(select 1 from order_documents where order_id=$1) issued`,[p.id]);
  if (day.issued) throw new ApiError(409,'По заказу уже выписана накладная');
  const expiry = await finishedExpirySettings(c);
  const covered = semi ? 0 : (await productionCoverage(c,p)).get(skuId) ?? 0;
  const limit = Math.max(0,line.packQty-covered);
  if (!semi && (planned>limit || output>limit))
    throw new ApiError(409,'Выпуск превышает остаток заказа. Осталось '+limit+' уп.');
  const waste = input.waste==null ? 0 : reqNum(input,'waste');
  if (waste<0) throw new ApiError(400,'Отходы не могут быть отрицательными');
  const producedOn = lotDate(input.producedOn) ?? day.today;
  const expiresOn = lotDate(input.expiresOn);
  if (!expiresOn || producedOn>day.today || expiresOn<=producedOn) throw new ApiError(400,'Укажите фактическую дату выпуска и срок после неё');
  const packages = semi ? [] : line.recipe.packages;
  if (!semi && producedOn>p.date)
    throw new ApiError(409,'Дата выпуска готовой продукции позже даты доставки');
  if (!semi && (!expiryValidOn(expiresOn,p.date,expiry.expiryDateInclusive)
      || !expiryValidOn(expiresOn,day.today,expiry.expiryDateInclusive)))
    throw new ApiError(409, expiry.expiryDateInclusive
      ? 'Срок готовой продукции не может быть раньше сегодняшнего дня и даты доставки'
      : 'Срок готовой продукции должен быть позже сегодняшнего дня и даты доставки');
  if (!semi && expiry.minShelfDaysOnShip>0 && expiresOn<shiftDay(p.date,expiry.minShelfDaysOnShip))
    throw new ApiError(409,'Срок готовой продукции должен быть не меньше чем через '+expiry.minShelfDaysOnShip+' дн. после даты доставки');
  if (packages.length && producedOn!==day.today)
    throw new ApiError(409,'Выпуск с тарой доступен только за сегодня. Историческая стоимость и остаток тары не подтверждены');
  const use = input.usePrep ?? [];
  if (!Array.isArray(use)) throw new ApiError(400,'Не указан состав заготовок');
  const {raw,prep} = demand(cards,product,planned*(semi ? 1 : line.qtyBase),use);
  const rawQty = overrides(input.raw,[...raw.keys()]);
  const packQty = overrides(input.packages,packages);
  const prepQty = overrides(input.preps,[...prep.keys()]);
  const at = producedOn+' 12:00:00 Europe/Belgrade';
  const ids = [...raw.keys()].sort((a,b)=>a-b);
  if (lock) {
    await c.query('select id from materials where id=any($1) order by id for share',[ids]);
    await c.query('select product_id from stock where product_id=any($1) order by product_id for update',[ids]);
    await c.query('select id from stock_lots where product_id=any($1) order by id for update',[ids]);
  }
  const {rows:materials} = await c.query(`select m.id,m.name,m.active,m.unit_id,u.code unit,s.qty,s.avg_cost,
      (select max(id) from movements where product_id=m.id) journal,
      (select jsonb_agg(jsonb_build_array(l.id,l.qty_left,l.reserved_qty,l.unit_cost,l.held,l.status,l.location_code,
        l.expires_on,l.received_on,l.expiry_source,l.supplier_batch) order by l.id) from stock_lots l where l.product_id=m.id) lots
    from materials m join units u on u.id=m.unit_id left join stock s on s.product_id=m.id
    where m.id=any($1) order by m.id`,[ids]);
  if (materials.length!==ids.length || materials.some(m=>!m.active)) throw new ApiError(409,'Материал удалён или в архиве');
  const units = new Map(cards.flatMap(card=>card.nodes.map(n=>[n.material,n.unitId] as const)));
  const raws = [];
  for (const m of materials) {
    if (units.get(m.id)!==m.unit_id) throw new ApiError(409,'После подтверждения изменилась единица сырья «'+m.name+'»');
    const norm = precise(raw.get(m.id)!);
    const qty = positive(rawQty.get(m.id) ?? norm);
    const chosen = await fifoPreview(c,m.id,qty,at);
    raws.push({id:m.id,name:m.name,unit:m.unit,norm,qty,...chosen});
  }
  const {rows:containers} = await c.query(`select id,name,qty::float8 available,avg_cost::float8 as "unitCost"
    from packages where id=any($1) order by id ${lock?'for update':''}`,[packages]);
  if (containers.length!==packages.length) throw new ApiError(409,'Комплект тары недоступен');
  const packs = containers.map(r=>{
    const qty = positive(packQty.get(r.id) ?? output,true);
    return {...r,qty,norm:output,unit:'шт',enough:r.available>=qty && r.unitCost>0,cost:qty*r.unitCost};
  });
  const preps = [];
  for (const [id,q] of [...prep.entries()].sort(([a],[b])=>a-b)) {
    const card = cards.find(x=>x.id===id)!;
    const norm = precise(q);
    const qty = positive(prepQty.get(id) ?? norm);
    const {rows} = await c.query(`select id,(remaining-reserved-frozen)::float8 free,(cost/qty)::float8 as "unitCost",expires_on::text expiry
      from pilot_batches where product_id=$1 and sku_id is null and not held and remaining>reserved+frozen
      and location_code='central' and produced_on<=$2
      and (expires_on>$2 or (${expiryInclusiveSql()} and expires_on=$2)) and formula_key=$3
      order by expires_on,id ${lock?'for update':''}`,[id,producedOn,formulaKey(line,id)]);
    let left=qty, cost=0;
    const takes = [];
    for (const r of rows) {
      const take = Math.min(left,r.free);
      if (take>0) takes.push({batchId:r.id,qty:take,unitCost:r.unitCost,expiresOn:r.expiry});
      cost+=take*r.unitCost;
      left=precise(left-take);
    }
    preps.push({id,name:card.name,unit:card.unit,norm,qty,cost,takes,available:rows.reduce((s,r)=>s+r.free,0),enough:left===0});
  }
  const all = [...raws,...packs,...preps];
  const complete = all.every(r=>r.enough);
  const cost = complete ? precise(all.reduce((s,r)=>s+r.cost,0)) : null;
  const card = cards.find(x=>x.id===product)!;
  const facts = {skuId,product,semi,formulaKey:formulaKey(line,semi),name:card.name,unit:card.unit,
    planned,output,waste,producedOn,expiresOn,raws,packs,preps,cost,complete};
  const version = {заказ:fingerprint({p,covered,today:day.today}),сырьё:fingerprint(materials),тара:fingerprint(containers),
    заготовки:fingerprint(preps),расчёт:fingerprint(facts)};
  return {...facts,version,at};
}

export function produce(input:Input,actor:AuthUser) {
  return command(input,actor,'produce',async(c,p)=>{
    const f = await calculate(c,p,input,true);
    checkVersion(input.version,f.version,f);
    if (!f.complete || f.cost==null) throw new ApiError(409,'Не хватает сырья, заготовок, тары или данных о стоимости');
    // К моменту захвата последних остатков день производства мог измениться.
    const {rows:[time]} = await c.query(`select t::text stamp,(t at time zone 'Europe/Belgrade')::date::text today
      from (select clock_timestamp() t) clock`);
    const expiry = await finishedExpirySettings(c);
    if ((f.packs.length && f.producedOn!==time.today)
        || (!f.semi && !expiryValidOn(f.expiresOn,time.today,expiry.expiryDateInclusive)))
      throw new ApiError(409,'Сменился день выпуска. Обновите расчёт');
    const key = reqStr(input,'key');
    const {rows:[batch]} = await c.query(`insert into pilot_batches
      (version_id,sku_id,product_id,produced_on,expires_on,qty,remaining,cost,facts,created_by,formula_key)
      values($1,$2,$3,$4,$5,$6,$6,$7,$8,$9,$10) returning id`,
      [p.versionId,f.semi ? null : f.skuId,f.product,f.producedOn,f.expiresOn,f.output,f.cost,f,actor.id,f.formulaKey]);
    const newId = Number(batch.id);
    await recordMovement(c, { batchId: newId, kind: 'produce', qty: f.output, location: 'central',
      commandKey: key, actorId: actor.id,
      details: { orderId: p.id, skuId: f.skuId, productId: f.product, semi: f.semi,
        output: f.output, waste: f.waste, cost: f.cost } });
    const record = (lot:number|null,prep:number|null,pack:number|null,qty:number,unitCost:number)=>
      c.query('insert into pilot_batch_inputs(batch_id,lot_id,prep_id,package_id,qty,unit_cost) values($1,$2,$3,$4,$5,$6)',
        [batch.id,lot,prep,pack,qty,unitCost]);
    const doc = {type:'writeoff' as const,docType:'pilot_batch',docId:batch.id,actor,comment:'Выпуск №'+batch.id,
      at:f.producedOn===time.today ? time.stamp : f.at};
    for (const r of f.raws) {
      const written = await writeoffFifo(c,{...doc,productId:r.id,qty:r.qty});
      if (fingerprint(written.takes)!==fingerprint(r.takes)) throw new ApiError(409,'Изменился отбор сырья');
      for (const t of written.takes) await record(t.lotId,null,null,t.qty,t.unitCost);
    }
    for (const item of f.preps) for (const t of item.takes) {
      await c.query('update pilot_batches set remaining=remaining-$2 where id=$1',[t.batchId,t.qty]);
      await record(null,t.batchId,null,t.qty,t.unitCost);
      await recordMovement(c, { batchId: t.batchId, kind: 'consume_prep', qty: t.qty, location: 'central',
        commandKey: key, actorId: actor.id,
        details: { orderId: p.id, producedBatchId: newId, prepId: item.id } });
    }
    for (const box of f.packs) {
      await applyPackageMovement(c,{...doc,packageId:box.id,delta:-box.qty,unitCost:box.unitCost});
      await record(null,null,box.id,box.qty,box.unitCost);
    }
    return {batchId:newId,cost:f.cost,unitCost:f.cost/f.output,output:f.output};
  });
}
