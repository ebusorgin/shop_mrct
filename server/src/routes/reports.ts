/**
 * Отчёты офиса по продажам (отгрузкам) за период.
 *
 *   GET /api/reports/sales?from=YYYY-MM-DD&to=YYYY-MM-DD&by=items|stores|catalogs|months
 *                         &storeId=&catalogId=
 *
 * Считается по сохранённым заказам магазинов; себестоимость и прибыль
 * доступны только офису (роутер монтируется под requireOffice).
 */
import { accountingAccess } from '../services/accounting-guards';
import { Router } from 'express';
import { config } from '../config';
import { pool } from '../db';
import { ApiError, wrap } from '../http';
import { auditTx } from '../services/audit';
import { monthlyExportXlsx } from '../services/monthly-export';
import { chartsExportXlsx } from '../services/charts-export';
import { chartsReport } from '../services/charts-report';
import { laborReport } from '../services/labor-report';
import { salesReport, statisticsReport, type SalesReportGroup } from '../services/sales-report';
import { economicsReport } from '../services/economics-report';

export const reportsRouter = Router();

const GROUPS: SalesReportGroup[] = ['items', 'stores', 'catalogs', 'months', 'monthly'];
/** Максимальная длина периода: защищаем сервер от случайного «весь архив» с лишними строками. */
const MAX_RANGE_DAYS = 366 * 5;

function parseDate(raw: unknown, field: string): string {
  const value = typeof raw === 'string' ? raw : '';
  const parsed = new Date(`${value}T00:00:00Z`);
  if (
    !/^\d{4}-\d{2}-\d{2}$/.test(value) ||
    Number.isNaN(parsed.getTime()) ||
    parsed.toISOString().slice(0, 10) !== value
  ) {
    throw new ApiError(400, `${field}: требуется дата в формате YYYY-MM-DD`);
  }
  return value;
}

function parseId(raw: unknown, field: string): number | null {
  if (raw === undefined || raw === null || raw === '') return null;
  const n = Number(raw);
  if (!Number.isInteger(n) || n <= 0) {
    throw new ApiError(400, `${field}: требуется целое положительное число`);
  }
  return n;
}

function parseGroup(raw: unknown): SalesReportGroup {
  if (raw === undefined || raw === '') return 'items';
  if (typeof raw === 'string' && (GROUPS as string[]).includes(raw)) {
    return raw as SalesReportGroup;
  }
  throw new ApiError(400, 'by: ожидается items, stores, catalogs, months или monthly');
}

/** Проверенный период и ограничение длины (общее для отчёта и статистики). */
function parsePeriod(req: { query: Record<string, unknown> }): { from: string; to: string } {
  const from = parseDate(req.query.from, 'from');
  const to = parseDate(req.query.to, 'to');
  if (from > to) throw new ApiError(400, 'from: начало периода позже конца');

  const days = (Date.parse(`${to}T00:00:00Z`) - Date.parse(`${from}T00:00:00Z`)) / 86_400_000;
  if (days > MAX_RANGE_DAYS) {
    throw new ApiError(400, 'Период слишком длинный: максимум 5 лет');
  }
  return { from, to };
}

reportsRouter.get(
  '/sales',
  wrap(async (req, res) => {
    const { from, to } = parsePeriod(req);
    res.json(
      await salesReport({
        from,
        to,
        by: parseGroup(req.query.by),
        storeId: parseId(req.query.storeId, 'storeId'),
        catalogId: parseId(req.query.catalogId, 'catalogId'),
        compare: req.query.compare === '1' || req.query.compare === 'true',
      })
    );
  })
);

/** Сводная статистика: итоги, динамика и разрезы (месяцы, магазины, каталоги, позиции). */
reportsRouter.get(
  '/statistics',
  wrap(async (req, res) => {
    const { from, to } = parsePeriod(req);
    res.json(
      await statisticsReport({
        issuedOnly: config.pilot && req.query.issuedOnly==='1',
        from,
        to,
        storeId: parseId(req.query.storeId, 'storeId'),
        catalogId: parseId(req.query.catalogId, 'catalogId'),
      })
    );
  })
);

/**
 * GET /api/reports/economics?from=YYYY-MM-DD&to=YYYY-MM-DD
 * Экономика производства: выручка − сырьё − труд − накладные расходы.
 * Накладные заданы месячными суммами и разнесены на период по дням; расчёт
 * всегда глобальный по производству, поэтому storeId/catalogId не принимаются.
 */
reportsRouter.get(
  '/economics',
  wrap(async (req, res) => {
    const { from, to } = parsePeriod(req);
    res.json(await economicsReport({ from, to }));
  })
);

/**
 * GET /api/reports/monthly-export?from=YYYY-MM-DD&to=YYYY-MM-DD&storeId=&catalogId=
 * Месячная выгрузка по номенклатуре в Excel — та же выборка и тот же расчёт,
 * что на вкладке «По позициям», но в форме кассового отчёта.
 */
reportsRouter.get(
  '/monthly-export',
  wrap(async (req, res) => {
    const { from, to } = parsePeriod(req);
    const file = await monthlyExportXlsx({
      from,
      to,
      storeId: parseId(req.query.storeId, 'storeId'),
      catalogId: parseId(req.query.catalogId, 'catalogId'),
    });
    res.setHeader(
      'Content-Type',
      'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet'
    );
    res.setHeader('Content-Disposition', `attachment; filename="${file.fileName}"`);
    res.send(file.buffer);
  })
);

/**
 * GET /api/reports/charts?from=YYYY-MM-DD&to=YYYY-MM-DD&storeId=&catalogId=
 * Данные для вкладки «Графики»: временные ряды продаж, структуры, ABC/XYZ,
 * состав себестоимости, склад, закупки и списания. Офисный раздел — здесь есть
 * себестоимость.
 */
reportsRouter.get(
  '/charts',
  wrap(async (req, res) => {
    const { from, to } = parsePeriod(req);
    res.json(
      await chartsReport({
        from,
        to,
        storeId: parseId(req.query.storeId, 'storeId'),
        catalogId: parseId(req.query.catalogId, 'catalogId'),
      })
    );
  })
);

/**
 * GET /api/reports/labor?from=YYYY-MM-DD&to=YYYY-MM-DD&storeId=&catalogId=
 * Труд по рецептурам: человеко-часы, стоимость по средней зарплате и полная экономика.
 */
reportsRouter.get(
  '/labor',
  wrap(async (req, res) => {
    const { from, to } = parsePeriod(req);
    res.json(
      await laborReport({
        from,
        to,
        storeId: parseId(req.query.storeId, 'storeId'),
        catalogId: parseId(req.query.catalogId, 'catalogId'),
      })
    );
  })
);

/**
 * GET /api/reports/charts-export?from=YYYY-MM-DD&to=YYYY-MM-DD&storeId=&catalogId=
 * Те же числа, что на вкладке «Графики», листом на группу графиков + методика.
 */
reportsRouter.get(
  '/charts-export',
  wrap(async (req, res) => {
    const { from, to } = parsePeriod(req);
    const file = await chartsExportXlsx({
      from,
      to,
      storeId: parseId(req.query.storeId, 'storeId'),
      catalogId: parseId(req.query.catalogId, 'catalogId'),
    });
    res.setHeader(
      'Content-Type',
      'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet'
    );
    res.setHeader('Content-Disposition', `attachment; filename="${file.fileName}"`);
    res.send(file.buffer);
  })
);

/** Цена и себестоимость фасовки — положительные суммы с копейками. */
function parseMoney(raw: unknown, field: string): number | null {
  if (raw === undefined || raw === null || raw === '') return null;
  const n = Number(raw);
  if (!Number.isFinite(n) || n <= 0 || n > 1_000_000_000) {
    throw new ApiError(400, `${field}: ожидается положительное число`);
  }
  return Math.round(n * 100) / 100;
}

/**
 * PATCH /api/reports/skus — исправить цену и/или себестоимость фасовок из отчёта.
 * Body: { items: [{ packagingId, price?, costPrice? }] } — до 500 позиций за раз.
 * Меняет product_skus.price / cost_price; отчёты пересчитываются (цены текущие).
 */
reportsRouter.patch(
  '/skus',
  accountingAccess('price'),
  wrap(async (req, res) => {
    const raw = (req.body ?? {}) as Record<string, unknown>;
    if (!Array.isArray(raw.items) || !raw.items.length) {
      throw new ApiError(400, 'items: требуется непустой список позиций');
    }
    if (raw.items.length > 500) {
      throw new ApiError(400, 'items: не больше 500 позиций за раз');
    }

    const items = raw.items.map((value, index) => {
      if (!value || typeof value !== 'object') {
        throw new ApiError(400, `items[${index}]: ожидается объект`);
      }
      const row = value as Record<string, unknown>;
      const packagingId = Number(row.packagingId);
      if (!Number.isInteger(packagingId) || packagingId <= 0) {
        throw new ApiError(400, `items[${index}].packagingId: требуется целое положительное число`);
      }
      const price = parseMoney(row.price, `items[${index}].price`);
      const costPrice = parseMoney(row.costPrice, `items[${index}].costPrice`);
      if (price == null && costPrice == null) {
        throw new ApiError(400, `items[${index}]: укажите цену или себестоимость`);
      }
      return { packagingId, price, costPrice };
    });

    const ids = items.map((item) => item.packagingId);
    if (new Set(ids).size !== ids.length) {
      throw new ApiError(400, 'items: позиции не должны повторяться');
    }

    const client = await pool.connect();
    try {
      await client.query('begin');
      if (config.pilot) await client.query('select pg_advisory_xact_lock(71004,1)');
      const { rows: found } = await client.query<{ id: number; price: number; cost: number }>(
        `select s.id, s.price::float8 price, s.cost_price::float8 cost
           from product_skus s
          where s.id = any($1::int[])
            for update`,
        [ids]
      );
      if (found.length !== ids.length) throw new ApiError(404, 'Фасовка не найдена');

      for (const item of items) {
        const sets: string[] = [];
        const values: unknown[] = [];
        if (item.price != null) {
          values.push(item.price);
          sets.push(`price = $${values.length}`);
        }
        if (item.costPrice != null) {
          values.push(item.costPrice);
          sets.push(`cost_price = $${values.length}`);
        }
        values.push(item.packagingId);
        await client.query(
          `update product_skus set ${sets.join(', ')} where id = $${values.length}`,
          values
        );
      }

      await auditTx(client, req.user, {
        action: 'update',
        entity: 'product',
        entityId: ids.length === 1 ? ids[0] : 'skus',
        title: `Цены и себестоимость фасовок · ${items.length}`,
        details: {
          items: items.map((item) => ({
            packagingId: item.packagingId,
            before: found.find(row => row.id === item.packagingId),
            price: item.price,
            costPrice: item.costPrice,
          })),
        },
      });
      await client.query('commit');
    } catch (err) {
      await client.query('rollback').catch(() => undefined);
      throw err;
    } finally {
      client.release();
    }

    res.json({ ok: true, updated: items.length });
  })
);
