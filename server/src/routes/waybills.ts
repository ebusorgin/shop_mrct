import * as fs from 'fs';
import * as path from 'path';
import { accountingAccess } from '../services/accounting-guards';
import { PoolClient } from 'pg';
import { Router } from 'express';
import { pool, tx } from '../db';
import { config } from '../config';
import { ApiError, optNum, reqArr, reqNum, reqStr, wrap } from '../http';
import { checkParts, lotFields, lotInput, lotParts, type LotPart } from '../services/lot-parts';
import { applyMovement, receiveWithLot, revalueCoveredStock, type MoveInput } from '../services/stock';
import { loadUnits, toBaseCross, loadProductConv, type ProdConv } from '../services/expansion';
import { auditTx, type Actor } from '../services/audit';

export const waybillsRouter = Router();

export const round2 = (n: number): number => Math.round(n * 100) / 100;

export interface WaybillInItem {
  productId: number;
  qty: number;
  unitId: number;
  price: number | null;
  /** Ставка PDV в % (5/10/20); null — без НДС / нет данных. */
  vatRate?: number | null;
  supplierBatch?: string;
  expiresOn?: string;
  receivedOn?: string;
  noExpiry?: boolean;
  held?: boolean;
  parts?: LotPart[];
}

export interface WaybillInHead {
  number: string;
  supplier: string;
  docDate: string | null;
  fileName?: string | null;
  storedFile?: string | null;
  /** Байты фото/скана — хранятся в БД (file_data), диск лишь кэш. */
  fileData?: Buffer | null;
  fileMime?: string | null;
  /** Дополнительные листы/дубли фото той же накладной: [{stored, name, mime, data}]. */
  extraFiles?: { stored: string; name: string; mime: string; data: Buffer }[] | null;
  currency?: string | null;
  supplierPib?: string | null;
  /** Напечатанные в документе итоги (для сверки с пересчётом по строкам). */
  docTotalNet?: number | null;
  docTotalVat?: number | null;
  docTotalGross?: number | null;
  /** Кто принял накладную на склад: пишем в waybills.accepted_by/accepted_login. */
  actor?: Actor;
}

/**
 * Создаёт накладную и приходует её на склад в переданном клиенте (транзакция снаружи).
 * Общая для ручного POST и подтверждения GPT-импорта.
 * Цены в накладных — без PDV, поэтому в себестоимость идёт price, а НДС хранится отдельно.
 */
export async function ingestWaybill(client: PoolClient, head: WaybillInHead, items: WaybillInItem[]): Promise<number> {
  // один номер накладной — один действующий документ (страховка от «два раза одно фото»/повторного ввода);
  // отменённая («reversed») накладная номер освобождает — после отката документ можно принять заново
  const { rows: dup } = await client.query(
    "select id, doc_date::text as \"docDate\" from waybills where btrim(number) = btrim($1) and status <> 'reversed' limit 1",
    [head.number]
  );
  if (dup.length) {
    const d = dup[0].docDate ? ', от ' + String(dup[0].docDate).slice(0, 10) : '';
    throw new ApiError(409, `Накладная №${head.number} уже проведена (#${dup[0].id}${d}) — документы с одним номером принимать нельзя`);
  }
  const units = await loadUnits(client);
  let totalNet = 0;
  let totalVat = 0;
  for (const it of items) {
    const net = it.qty * (it.price ?? 0);
    totalNet += net;
    // НДС в печатных документах округлён по строкам — суммируем тоже так, иначе Σ не бьётся с напечатанным на полкопейки
    totalVat += round2((net * (it.vatRate ?? 0)) / 100);
  }
  const extras = head.extraFiles?.length
    ? head.extraFiles.map((f) => ({ stored: f.stored, name: f.name, mime: f.mime, data: f.data.toString('base64') }))
    : null;
  let waybillId: number;
  try {
    const { rows: wb } = await client.query<{ id: number }>(
      `insert into waybills (number, supplier, doc_date, file_name, stored_file, file_data, file_mime, extra_files,
                             currency, supplier_pib, total_net, total_vat, total_gross,
                             doc_total_net, doc_total_vat, doc_total_gross,
                             accepted_by, accepted_login, accepted_at)
       values ($1, $2, coalesce($3::date, (now() at time zone 'Europe/Belgrade')::date), $4, $5, $6, $7, $8,
               coalesce($9, 'RSD'), $10, $11, $12, $13, $14, $15, $16,
               $17, $18, now())
       returning id`,
      [
        head.number, head.supplier, head.docDate, head.fileName ?? null, head.storedFile ?? null,
        head.fileData ?? null, head.fileMime ?? null,
        extras ? JSON.stringify(extras) : null,
        head.currency ?? null, head.supplierPib ?? null,
        round2(totalNet), round2(totalVat), round2(round2(totalNet) + round2(totalVat)),
        head.docTotalNet ?? null, head.docTotalVat ?? null, head.docTotalGross ?? null,
        head.actor?.id ?? null, head.actor?.login ?? null,
      ]
    );
    waybillId = wb[0].id;
  } catch (e) {
    // Параллельные запросы прошли предварительную проверку одновременно — уникальный
    // индекс ловит дубль; наружу это должно быть 409, а не 500.
    if ((e as { code?: string }).code === '23505') {
      throw new ApiError(409, `Накладная №${head.number} уже проведена — документы с одним номером принимать нельзя`);
    }
    throw e;
  }

  if (!items.length) throw new ApiError(400, 'Добавьте строки накладной');
  if (config.pilot) await client.query(
    'select id from materials where id=any($1::int[]) order by id for share', [items.map(i => i.productId)]);
  const movesToApply: { productId: number; qtyBase: number; costBase: number;
    itemId: number; part: LotPart }[] = [];
  for (const it of items) {
    if (!Number.isFinite(it.price ?? 0) || (it.price ?? 0)<0) throw new ApiError(400, 'Цена не может быть отрицательной');
    if (!Number.isFinite(it.qty) || it.qty <= 0) throw new ApiError(400, 'Количество должно быть > 0');
    // склад принимает строго базовые единицы (г/мл/шт): перевод «kg с бумаги -> г» делает импорт
    const u = units.get(it.unitId);
    if (!u) throw new ApiError(400, `Единица #${it.unitId} не найдена — приход только в базовых единицах (г/мл/шт)`);
    if (!config.pilot && u.factor !== 1) throw new ApiError(400, `Приход в «${it.unitId}» запрещён: хранение только в базовых (г/мл/шт)`);
    // базовая единица продукта + его коэффициенты пересчёта размерностей — для перевода и проверки
    const { rows: pr } = await client.query(
      'select name, active, shelf_life_days, unit_id, g_per_pcs::float8 as gp, ml_per_pcs::float8 as mp, g_per_ml::float8 as gm from materials where id = $1',
      [it.productId]
    );
    if (!pr.length) throw new ApiError(400, `Продукт #${it.productId} не найден`);
    if (config.pilot && !pr[0].active) throw new ApiError(409, 'Верните материал из архива перед приёмкой');
    const conv: ProdConv = {
      gPerPcs: pr[0].gp == null ? null : Number(pr[0].gp),
      mlPerPcs: pr[0].mp == null ? null : Number(pr[0].mp),
      gPerMl: pr[0].gm == null ? null : Number(pr[0].gm),
    };
    let qtyBase: number;
    try {
      qtyBase = toBaseCross(it.qty, it.unitId, pr[0].unit_id, units, conv);
    } catch (e) {
      // Без контекста строки ошибка размераностей выглядит как «ничего не произошло»:
      // человек должен видеть, какой именно товар и какую единицу поправить.
      if (e instanceof ApiError) {
        const { rows: codes } = await client.query(
          'select id, code from units where id = any($1::int[])',
          [[it.unitId, pr[0].unit_id]]
        );
        const codeOf = (id: number) => (codes.find((x: { id: number }) => x.id === id)?.code as string | undefined) ?? String(id);
        throw new ApiError(
          400,
          `«${pr[0].name}»: строка приходит в «${codeOf(it.unitId)}», а товар хранится в «${codeOf(pr[0].unit_id as number)}». ` +
            `Смените единицу этой строки на «${codeOf(pr[0].unit_id as number)}» в карточке (количество пересчитается) или задайте коэффициент «грамм в 1 мл (плотность)» в номенклатуре товара.`
        );
      }
      throw e;
    }
    // себестоимость за каноничную базовую единицу — из денег строки (работает и при кросс-размерном приходе)
    if (config.pilot) qtyBase = Number(qtyBase.toFixed(9));
    if (!(qtyBase>0) || !Number.isFinite(qtyBase)) throw new ApiError(400, 'Проверьте коэффициент пересчёта');
    const money = it.qty * (it.price ?? 0);
    const costBase = qtyBase > 0 ? money / qtyBase : 0;
    const vatAmount = round2((money * (it.vatRate ?? 0)) / 100);

    const { rows: [item] } = await client.query(
      `insert into waybill_items (waybill_id, product_id, qty, unit_id, price, vat_rate, vat_amount,
                                  stock_unit_id, stock_qty, conversion_factor, stock_unit_cost)
       values ($1,$2,$3,$4,$5,$6,$7,$8,$9,$9::numeric / $3::numeric,$10) returning id`,
      [waybillId, it.productId, it.qty, it.unitId, it.price ?? 0, it.vatRate ?? null, vatAmount,
        config.pilot ? pr[0].unit_id : null, config.pilot ? qtyBase : null, config.pilot ? costBase : null]
    );
    const parts = config.pilot && it.parts ? lotParts(it.parts)
      : [{ qty: it.qty, price: it.price ?? 0, ...lotFields({ ...it }) }];
    if (config.pilot) {
      await checkParts(client, parts, it.qty, it.price ?? 0, pr[0].shelf_life_days, it.qty);
    }
    // Последней части достаётся остаток округления складского количества.
    let remaining = qtyBase;
    for (const [index, part] of parts.entries()) {
      const amount = index === parts.length-1 ? remaining : Number((qtyBase * part.qty / it.qty).toFixed(9));
      if (amount <= 0) throw new ApiError(400, 'Слишком малая часть для выбранной единицы');
      remaining = Number((remaining-amount).toFixed(9));
      movesToApply.push({ productId: it.productId, qtyBase: amount,
        costBase: part.qty * part.price / amount, itemId: item.id, part });
    }
  }

  // Склад блокируем строго по возрастанию product_id: две накладные с общими
  // товарами в разном порядке строк иначе упираются в дедлок PostgreSQL.
  for (const m of [...movesToApply].sort((a, b) => a.productId - b.productId)) {
    const move: MoveInput = {
      productId: m.productId,
      type: 'receipt',
      delta: m.qtyBase,
      unitCost: m.costBase,
      docType: 'waybill',
      docId: waybillId,
      comment: `Приход по накладной №${head.number}`,
      actor: head.actor ?? null,
    };
    if (config.pilot) {
      await receiveWithLot(client, { ...move, receivedOn: m.part.receivedOn,
        waybillItemId: m.itemId, supplierBatch: m.part.supplierBatch, expiresOn: m.part.expiresOn,
        noExpiry: m.part.noExpiry, held: m.part.held, documentQty: m.part.qty, documentPrice: m.part.price });
    } else {
      await applyMovement(client, move);
    }
  }
  return waybillId;
}

waybillsRouter.get(
  '/',
  wrap(async (_req, res) => {
    const { rows } = await pool.query(`
      select w.id, w.number, w.supplier, to_char(w.doc_date,'YYYY-MM-DD') as "docDate",
             w.status, count(i.id) as "itemsCount",
             (w.stored_file is not null or w.file_data is not null) as "hasFile",
             coalesce(jsonb_array_length(w.extra_files), 0) as "extraCount",
             w.accepted_login as "acceptedLogin",
             (select coalesce(nullif(btrim(u.full_name), ''), w.accepted_login) from users u where u.id = w.accepted_by) as "acceptedName",
             to_char(w.accepted_at, 'YYYY-MM-DD HH24:MI') as "acceptedAt",
             w.reversed_login as "reversedLogin",
             (select coalesce(nullif(btrim(u.full_name), ''), w.reversed_login) from users u where u.id = w.reversed_by) as "reversedName",
             to_char(w.reversed_at, 'YYYY-MM-DD HH24:MI') as "reversedAt",
             coalesce(sum(i.qty * i.price), 0)::float8 as total
        from waybills w
        left join waybill_items i on i.waybill_id = w.id
       group by w.id
       order by w.doc_date desc, w.id desc`);
    res.json(rows);
  })
);

/** Отдаёт прикреплённое фото/скан/PDF накладной: сначала из БД, на худой конец с диска. ?att=N — дополнительный лист (с 0). */
waybillsRouter.get(
  '/:id/file',
  wrap(async (req, res) => {
    const att = Number(req.query.att ?? -1);
    if (att >= 0) {
      // дополнительный лист: байты живут в extra_files (jsonb), диск — кэш
      const { rows: ex } = await pool.query('select extra_files from waybills where id = $1', [req.params.id]);
      const f = (ex[0]?.extra_files ?? [])[att];
      if (!f) throw new ApiError(404, 'Лист не найден');
      // data — base64 в jsonb (исторически мог лежать и как {"type":"Buffer",...})
      const buf: Buffer | null =
        typeof f.data === 'string' && f.data
          ? Buffer.from(f.data, 'base64')
          : Array.isArray(f.data?.data)
            ? Buffer.from(f.data.data)
            : Buffer.isBuffer(f.data)
              ? f.data
              : null;
      if (buf) {
        res.setHeader('Content-Type', f.mime || 'application/octet-stream');
        res.setHeader('Content-Disposition', `inline; filename="${encodeURIComponent(f.name ?? f.stored ?? `лист ${att + 2}`)}"`);
        res.send(buf);
        return;
      }
      const disk = f.stored && path.join(config.uploadsDir, path.basename(f.stored));
      if (disk && fs.existsSync(disk)) {
        res.sendFile(disk);
        return;
      }
      throw new ApiError(404, 'Файл листа не найден ни в БД, ни на диске');
    }
    const { rows } = await pool.query(
      "select stored_file, file_name, file_mime, octet_length(file_data) as sz, case when file_data is null then null else file_data end as data from waybills where id = $1",
      [req.params.id]
    );
    if (!rows.length) throw new ApiError(404, 'Накладная не найдена');
    const r = rows[0];
    if (r.data) {
      res.setHeader('Content-Type', r.file_mime ?? 'application/octet-stream');
      res.setHeader('Content-Disposition', `inline; filename="${encodeURIComponent(r.file_name ?? r.stored_file ?? 'document')}"`);
      res.send(r.data); // pg отдаёт bytea как Buffer
      return;
    }
    if (!r.stored_file) throw new ApiError(404, 'Файл у накладной не прикреплён');
    const candidates = [r.stored_file, path.join(config.uploadsDir, path.basename(r.stored_file)), path.join(process.cwd(), 'uploads', path.basename(r.stored_file))];
    const abs = candidates.find((c) => fs.existsSync(c) && fs.statSync(c).isFile());
    if (!abs) throw new ApiError(404, 'Файл не найден ни в БД, ни на диске');
    res.sendFile(abs);
  })
);

waybillsRouter.get(
  '/:id',
  wrap(async (req, res) => {
    const { rows: head } = await pool.query(
      `select w.id, w.number, w.supplier, to_char(w.doc_date,'YYYY-MM-DD') as "docDate", w.status,
              w.file_name as "fileName", (w.stored_file is not null or w.file_data is not null) as "hasFile",
              w.extra_files as "extraFiles",
              w.currency, w.supplier_pib as "supplierPib",
              w.accepted_login as "acceptedLogin",
              coalesce(nullif(btrim(au.full_name), ''), w.accepted_login) as "acceptedName",
              to_char(w.accepted_at, 'DD.MM.YYYY HH24:MI') as "acceptedAt",
              w.reversed_login as "reversedLogin",
              coalesce(nullif(btrim(ru.full_name), ''), w.reversed_login) as "reversedName",
              to_char(w.reversed_at, 'DD.MM.YYYY HH24:MI') as "reversedAt",
              w.total_net::float8 as "totalNet", w.total_vat::float8 as "totalVat", w.total_gross::float8 as "totalGross",
              w.doc_total_net::float8 as "docTotalNet", w.doc_total_vat::float8 as "docTotalVat", w.doc_total_gross::float8 as "docTotalGross"
         from waybills w
         left join users au on au.id = w.accepted_by
         left join users ru on ru.id = w.reversed_by
        where w.id = $1`,
      [req.params.id]
    );
    if (!head.length) throw new ApiError(404, 'Накладная не найдена');
    const { rows: items } = await pool.query(
      `select i.id, i.product_id as "productId", p.name as "productName",
              i.stock_unit_id as "stockUnitId", i.stock_qty::float8 as "stockQty",
              round(i.qty*i.price,2)::float8 as "lineNet",
              (round(i.qty*i.price,2)-i.qty*i.price)::float8 as "roundingDelta",
              (i.stock_qty is null) as "needsReview",
              i.conversion_factor::float8 as "conversionFactor", i.stock_unit_cost::float8 as "stockUnitCost",
              (select coalesce(json_agg(json_build_object('id', l.id, 'qty', l.qty, 'qtyLeft', l.qty_left,
                  'supplierBatch', l.supplier_batch, 'expiresOn', l.expires_on, 'expirySource', l.expiry_source,
                  'receivedOn',l.received_on,'unitCost',l.unit_cost,'held',l.held,
                  'documentQty',l.document_qty,'documentPrice',l.document_price,
                  'status', l.status, 'location', l.location_code) order by l.id), '[]')
                 from stock_lots l where l.waybill_item_id = i.id) as lots,
              i.qty::float8 as qty, i.unit_id as "unitId", u.code as "unitCode",
              i.price::float8 as price, i.vat_rate::float8 as "vatRate", i.vat_amount::float8 as "vatAmount"
         from waybill_items i
         join materials p on p.id = i.product_id
         join units u on u.id = i.unit_id
        where i.waybill_id = $1 order by i.id`,
      [req.params.id]
    );
    const { extraFiles, ...rest } = head[0];
    // байты (base64) в выдачу не тащим — клиент листает их через /file?att=
    res.json({
      ...rest,
      extraFiles: Array.isArray(extraFiles) ? extraFiles.map(({ data: _d, ...m }: { data?: unknown }) => m) : null,
      items,
    });
  })
);

/**
 * Создаёт накладную и сразу приходует на склад (одна транзакция).
 * items: [{productId, qty, unitId, price}] — цена за указанную единицу.
 */
waybillsRouter.post(
  '/',
  accountingAccess('receive'),
  wrap(async (req, res) => {
    const number = reqStr(req.body, 'number');
    const supplier = typeof req.body.supplier === 'string' ? req.body.supplier.trim() : '';
    const docDate = typeof req.body.docDate === 'string' ? req.body.docDate : null;
    const items = reqArr(req.body, 'items').map((it) => ({
      ...lotInput(it),
      productId: reqNum(it, 'productId'),
      qty: reqNum(it, 'qty'),
      unitId: reqNum(it, 'unitId'),
      price: optNum(it, 'price'),
    }));
    const id = await postWaybill({ number, supplier, docDate, actor: req.user }, items);
    res.status(201).json({ id });
  })
);

/**
 * Ручной приход накладной: создание + проводки + журнал в одной транзакции.
 * runTx — исполнитель транзакции; в тестах подставляют in-memory фейк, по умолчанию настоящая tx через pool.
 */
export async function postWaybill(
  head: Pick<WaybillInHead, 'number' | 'supplier' | 'docDate' | 'actor'>,
  items: WaybillInItem[],
  runTx: typeof tx = tx
): Promise<number> {
  return runTx(async (client) => {
    const waybillId = await ingestWaybill(client, head, items);
    await auditTx(client, head.actor, {
      action: 'post',
      entity: 'waybill',
      entityId: waybillId,
      title: `Накладная №${head.number}${head.supplier ? ' · ' + head.supplier : ''}`,
      details: { mode: 'manual', items: items.length, supplier: head.supplier, docDate: head.docDate },
    });
    return waybillId;
  });
}

/**
 * Откат (сторно) накладной: движения прихода аннулируются, а остатки и средневзвешенная
 * себестоимость затронутых продуктов пересчитываются «как будто накладной никогда не было» —
 * иначе отменённая цена навсегда отравляет avg_cost.
 */
waybillsRouter.post(
  '/:id/reverse',
  accountingAccess('reverse'),
  wrap(async (req, res) => {
    const reason = typeof req.body?.reason === 'string' ? req.body.reason.trim() : '';
    if (config.pilot && !reason) throw new ApiError(400, 'Укажите причину отмены прихода');
    const affected = await reverseWaybill(Number(req.params.id), req.user, tx, reason);
    res.json({ ok: true, productsRecalculated: affected });
  })
);

/**
 * Откат (сторно) накладной: движения прихода аннулируются, а остатки и средневзвешенная
 * себестоимость затронутых продуктов пересчитываются «как будто накладной никогда не было» —
 * иначе отменённая цена навсегда отравляет avg_cost.
 * runTx — исполнитель транзакции; в тестах подставляют in-memory фейк, по умолчанию настоящая tx через pool.
 */
export async function reverseWaybill(waybillId: number, actor: Actor, runTx: typeof tx = tx, reason = ''): Promise<number> {
  return runTx(async (c) => {
    const { rows: st } = await c.query('select id, number, status from waybills where id = $1 for update', [waybillId]);
    if (!st.length) throw new ApiError(404, 'Накладная не найдена');
    if (st[0].status === 'reversed') throw new ApiError(409, 'Накладная уже отменена');

    const { rows: items } = await c.query(
      `select i.id, i.product_id as "productId", i.qty::float8 as qty, i.unit_id as "unitId", p.unit_id as "baseUnitId",
              i.stock_qty as "stockQty", i.stock_unit_id as "stockUnitId"
         from waybill_items i join materials p on p.id = i.product_id where i.waybill_id = $1`,
      [waybillId]
    );
    if (!items.length) throw new ApiError(409, 'У накладной нет позиций — отменять нечего');

    const units = await loadUnits(c);
    const convMap = await loadProductConv(c);
    const productIds = [...new Set(items.map((i) => i.productId as number))].sort((a, b) => a - b);
    await c.query('select 1 from stock where product_id = any($1::int[]) order by product_id for update', [productIds]);
    // 1) сторнируем приход (с проверкой, что товар ещё не растащен со склада)
    for (const it of items) {
      if (it.stockQty != null) {
        if (it.stockUnitId !== it.baseUnitId) throw new ApiError(409, 'Сменилась складская единица. Требуется сверка');
        const { rows: lots } = await c.query(
          `select l.id, l.qty, l.unit_cost, l.qty_left=l.qty and l.status='active' and l.reserved_qty=0
             and l.location_code='central' and l.doc_type='waybill' and l.doc_id=$3
             and exists(select 1 from movements mv where mv.lot_id=l.id and mv.type='receipt'
                  and mv.doc_type='waybill' and mv.doc_id=$3 and mv.qty=l.qty)
             and not exists(select 1 from movements mv where mv.lot_id=l.id and mv.type<>'receipt')
             and not exists(select 1 from pilot_lot_acts a where a.lot_id=l.id and a.kind='surplus') as intact
           from stock_lots l where waybill_item_id=$1 and product_id=$2 order by id for update`,
          [it.id, it.productId, waybillId]);
        const total = lots.reduce((sum, l) => sum+Number(l.qty), 0);
        if (!lots.length || lots.some(l => !l.intact) || Math.abs(total-Number(it.stockQty))>1e-9) {
          throw new ApiError(409, 'Партия уже использована, зарезервирована или расходится с накладной');
        }
        for (const lot of lots) {
          await c.query("update stock_lots set qty_left=0, status='reversed' where id=$1", [lot.id]);
          await applyMovement(c, {
            productId: it.productId, type: 'writeoff', delta: -Number(lot.qty), unitCost: Number(lot.unit_cost),
            docType: 'waybill', docId: waybillId, lotId: lot.id, comment: `Отмена накладной №${st[0].number}`, actor,
          });
        }
        continue;
      }
      if (config.pilot) throw new ApiError(409, 'У прежнего прихода нет снимка пересчёта. Требуется сверка');
      const qtyBase = toBaseCross(it.qty, it.unitId, it.baseUnitId, units, convMap.get(it.productId));
      await applyMovement(c, {
        productId: it.productId,
        type: 'writeoff',
        delta: -qtyBase,
        docType: 'waybill',
        docId: waybillId,
        comment: `Отмена накладной №${st[0].number}`,
        actor,
      });
    }

    // сначала помечаем отменённой — чтобы пересчёт ниже исключил и её движения
    await c.query(
      "update waybills set status = 'reversed', reversed_by = $2, reversed_login = $3, reversed_at = now() where id = $1",
      [waybillId, actor?.id ?? null, actor?.login ?? null]
    );

    // разбор этой накладной возвращается в «только что распознан»: в «Накладных в работе»
    // задание снова можно открыть и приходовать, отметки «уже проведено» нет
    await c.query(
      `update import_jobs
          set status = 'parsed', waybill_id = null, updated_at = now()
        where waybill_id = $1 and status = 'posted'`,
      [waybillId]
    );

    // 2) пересчёт остатка и avg_cost по журналу; движения ВСЕХ отменённых накладных
    //    (приход и сторно) выбрасываются — иначе сторно одной отмены, проигранное при
    //    пересчёте другой, заново отравляет средневзвешенную цену
    for (const pid of productIds) {
      if (config.pilot) {
        await revalueCoveredStock(c, pid);
        continue;
      }
      const { rows: mv } = await c.query(
        `select type, qty::float8 as qty, unit_cost::float8 as cost from movements
          where product_id = $1
            and not (coalesce(doc_type,'') = 'waybill'
                     and coalesce(doc_id,0) in (select id from waybills where status = 'reversed'))
          order by id`,
        [pid]
      );
      let q = 0;
      let ac = 0;
      for (const m of mv) {
        if (m.type === 'receipt') {
          const nq = q + m.qty;
          ac = nq > 0 ? (q * ac + m.qty * m.cost) / nq : m.cost;
          q = nq;
        } else {
          q += m.qty; // списания/корректировки среднюю цену не меняют
        }
      }
      await c.query('update stock set qty = $2, avg_cost = $3, updated_at = now() where product_id = $1', [pid, q, ac]);
    }

    await auditTx(c, actor, {
      action: 'reverse',
      entity: 'waybill',
      entityId: waybillId,
      title: `Накладная №${st[0].number}`,
      details: { productsRecalculated: productIds.length, reason, before: 'posted', after: 'reversed' },
    });

    return productIds.length;
  });
}
