/**
 * Выгрузка данных вкладки «Графики» в Excel: один лист на группу графиков,
 * числа те же, что на экране (chartsReport), плюс лист с методикой и списком
 * графиков, которые CRM сейчас не может построить.
 */
import ExcelJS from 'exceljs';
import { chartsReport, type ChartsOptions } from './charts-report';

const MONEY_FMT = '#,##0.00';
const QTY_FMT = '#,##0.000';
const PCT_FMT = '0.00';
const INT_FMT = '#,##0';
const BORDER = { style: 'thin' as const, color: { argb: 'FFD0D5DD' } };

export interface ChartsExportFile {
  buffer: Buffer;
  fileName: string;
}

/** Число вправо; null — прочерк, чтобы пустоту не принять за ноль. */
function put(row: ExcelJS.Row, column: number, value: number | null, format: string): void {
  const cell = row.getCell(column);
  if (value == null || !Number.isFinite(value)) {
    cell.value = '—';
    cell.alignment = { horizontal: 'right' };
    return;
  }
  cell.value = value;
  cell.numFmt = format;
  cell.alignment = { horizontal: 'right' };
}

interface TableSpec {
  sheet: string;
  title: string;
  note?: string;
  columns: { header: string; width: number }[];
  rows: (ExcelJS.CellValue | null)[][];
  /** Формат чисел по номеру колонки (1..N). */
  formats?: Record<number, string>;
  /** Строка «Итого» под таблицей. */
  totals?: (ExcelJS.CellValue | null)[];
}

function addTable(wb: ExcelJS.Workbook, spec: TableSpec): ExcelJS.Worksheet {
  const ws = wb.addWorksheet(spec.sheet, { views: [{ state: 'frozen', ySplit: 2 }] });
  ws.columns = spec.columns.map((c) => ({ width: c.width }));

  const title = ws.getRow(1);
  title.getCell(1).value = spec.title;
  title.getCell(1).font = { bold: true, size: 12 };
  title.height = 20;

  const head = ws.getRow(2);
  spec.columns.forEach((c, i) => {
    head.getCell(i + 1).value = c.header;
  });
  head.font = { bold: true, size: 10 };
  head.height = 32;
  head.alignment = { wrapText: true, vertical: 'bottom' };
  head.eachCell((cell) => {
    cell.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FFF2F4F7' } };
    cell.border = { top: BORDER, left: BORDER, bottom: BORDER, right: BORDER };
  });

  const formats = spec.formats ?? {};
  for (const raw of spec.rows) {
    const row = ws.addRow([]);
    raw.forEach((value, i) => {
      const col = i + 1;
      const format = formats[col];
      if (format != null) {
        put(row, col, typeof value === 'number' ? value : null, format);
      } else {
        row.getCell(col).value = value ?? null;
      }
      row.getCell(col).border = { bottom: BORDER };
    });
  }

  if (spec.totals) {
    const row = ws.addRow([]);
    spec.totals.forEach((value, i) => {
      const col = i + 1;
      const format = formats[col];
      if (format != null) {
        put(row, col, typeof value === 'number' ? value : null, format);
      } else {
        row.getCell(col).value = value ?? null;
      }
      row.getCell(col).font = { bold: true };
      row.getCell(col).border = { top: BORDER };
    });
  }

  if (spec.rows.length) {
    ws.autoFilter = { from: { row: 2, column: 1 }, to: { row: 2, column: spec.columns.length } };
  }
  if (spec.note) {
    ws.addRow([]);
    const note = ws.addRow([]);
    note.getCell(1).value = spec.note;
    note.getCell(1).font = { italic: true, size: 9, color: { argb: 'FF667085' } };
  }
  return ws;
}

/** Колонки money с `from` по `to` включительно. */
const moneyCols = (from: number, to: number, format = MONEY_FMT): Record<number, string> => {
  const out: Record<number, string> = {};
  for (let c = from; c <= to; c += 1) out[c] = format;
  return out;
};

const merge = (...maps: Record<number, string>[]): Record<number, string> =>
  Object.assign({}, ...maps);

export async function chartsExportXlsx(options: ChartsOptions): Promise<ChartsExportFile> {
  const report = await chartsReport(options);
  const money = report.currency;
  const labels = report.points.map((p) => p.label);
  const L = labels.length;

  const wb = new ExcelJS.Workbook();
  wb.creator = 'MIX markt CRM';
  wb.created = new Date();

  const dmy = (value: string): string => {
    const [y, m, d] = value.split('-');
    return `${d}.${m}.${y}`;
  };
  const period = `${dmy(report.from)} — ${dmy(report.to)}`;
  const granName =
    report.granularity === 'day' ? 'по дням' : report.granularity === 'week' ? 'по неделям' : 'по месяцам';
  const prevLabels =
    report.granularity === 'day'
      ? 'пред. период'
      : report.granularity === 'week'
        ? 'пред. неделя'
        : 'пред. месяц';
  const yearLabels =
    report.granularity === 'day'
      ? 'год назад'
      : report.granularity === 'week'
        ? 'та же неделя год назад'
        : 'тот же месяц год назад';

  // ---------- Динамика продаж ----------
  addTable(wb, {
    sheet: 'Динамика продаж',
    title: `Динамика продаж · ${period} (${granName})`,
    note: 'Ряды сравнения выровнены по номеру точки, а не по дате. Прибыль — только по позициям с заданной себестоимостью.',
    columns: [
      { header: 'Период', width: 14 },
      { header: `Выручка, ${money}`, width: 15 },
      { header: 'Себестоимость', width: 15 },
      { header: 'Валовая прибыль', width: 15 },
      { header: 'Маржа, %', width: 11 },
      { header: 'Наценка, %', width: 11 },
      { header: 'Food cost, %', width: 12 },
      { header: `Выручка · ${prevLabels}`, width: 16 },
      { header: `Выручка · ${yearLabels}`, width: 16 },
      { header: 'Кг отгружено', width: 13 },
      { header: 'Упаковок', width: 11 },
      { header: 'Заказов', width: 10 },
      { header: 'Позиций', width: 10 },
      { header: 'Цена за кг', width: 13 },
      { header: 'Прибыль за кг', width: 14 },
      { header: 'Средний чек', width: 13 },
      { header: 'Дней доставки', width: 13 },
    ],
    rows: report.points.map((p, i) => [
      p.label,
      p.revenue,
      p.cost,
      p.profit,
      p.marginPct,
      p.markupPct,
      p.foodCostPct,
      report.previous.points[i]?.revenue ?? null,
      report.lastYear.points[i]?.revenue ?? null,
      p.weightKg,
      p.packages,
      p.orders,
      p.positions,
      p.revenuePerKg,
      p.profitPerKg,
      p.avgCheck,
      p.deliveryDays,
    ]),
    totals: [
      'Итого',
      report.totals.revenue,
      report.totals.cost,
      report.totals.profit,
      report.totals.marginPct,
      report.totals.markupPct,
      report.totals.foodCostPct,
      report.previousTotals.revenue,
      report.lastYearTotals.revenue,
      report.totals.weightKg,
      report.totals.packages,
      report.totals.orders,
      report.totals.positions,
      report.totals.revenuePerKg,
      report.totals.profitPerKg,
      report.totals.avgCheck,
      report.totals.deliveryDays,
    ],
    formats: merge(
      moneyCols(2, 4),
      moneyCols(5, 7, PCT_FMT),
      moneyCols(8, 9),
      { 10: QTY_FMT, 11: INT_FMT, 12: INT_FMT, 13: INT_FMT },
      moneyCols(14, 16),
      { 17: INT_FMT }
    ),
  });

  // ---------- Структура продаж ----------
  addTable(wb, {
    sheet: 'Каталоги',
    title: `Выручка по каталогам · ${period} (${granName})`,
    note: 'Доля = выручка каталога ÷ общая выручка × 100. Заказы каталогов складывать нельзя — один заказ может быть из разных каталогов.',
    columns: [
      { header: 'Каталог', width: 28 },
      ...labels.map((label) => ({ header: label, width: 13 })),
      { header: `Выручка, ${money}`, width: 15 },
      { header: 'Себестоимость', width: 15 },
      { header: 'Валовая прибыль', width: 15 },
      { header: 'Маржа, %', width: 11 },
      { header: 'Кг', width: 12 },
      { header: 'Упаковок', width: 11 },
      { header: 'Заказов', width: 11 },
      { header: 'Доля, %', width: 11 },
    ],
    rows: report.catalogs.map((c) => [
      c.name,
      ...c.values,
      c.revenue,
      c.cost,
      c.profit,
      c.revenue > 0 && c.profit != null ? Math.round((c.profit / c.revenue) * 10000) / 100 : null,
      c.weightKg,
      c.packages,
      c.orders,
      c.sharePct,
    ]),
    formats: merge(
      moneyCols(2, L + 4),
      { [L + 5]: PCT_FMT, [L + 6]: QTY_FMT, [L + 7]: INT_FMT, [L + 8]: INT_FMT, [L + 9]: PCT_FMT }
    ),
  });

  addTable(wb, {
    sheet: 'Магазины',
    title: `Продажи по магазинам · ${period}`,
    columns: [
      { header: 'Магазин', width: 28 },
      { header: `Выручка, ${money}`, width: 15 },
      { header: 'Себестоимость', width: 15 },
      { header: 'Валовая прибыль', width: 15 },
      { header: 'Маржа, %', width: 11 },
      { header: 'Наценка, %', width: 11 },
      { header: 'Кг', width: 12 },
      { header: 'Упаковок', width: 11 },
      { header: 'Заказов', width: 11 },
      { header: 'Средний чек', width: 13 },
      { header: 'Доля, %', width: 11 },
    ],
    rows: report.stores.map((s) => [
      s.name,
      s.revenue,
      s.cost,
      s.profit,
      s.marginPct,
      s.markupPct,
      s.weightKg,
      s.packages,
      s.orders,
      s.avgCheck,
      s.sharePct,
    ]),
    formats: merge(
      moneyCols(2, 4),
      moneyCols(5, 6, PCT_FMT),
      { 7: QTY_FMT, 8: INT_FMT, 9: INT_FMT, 10: MONEY_FMT, 11: PCT_FMT }
    ),
  });

  // ---------- Позиции и классификации ----------
  addTable(wb, {
    sheet: 'Позиции ABC-XYZ',
    title: `Элементы номенклатуры · ${period} (${granName})`,
    note: 'ABC — по выручке: A ≤ 80 % накопленной доли, B ≤ 95 %, C остальные. XYZ — по коэффициенту вариации выручки между продающими периодами: X ≤ 10 %, Y ≤ 25 %, Z больше. Прочерк в CV и XYZ — продающих периодов меньше двух.',
    columns: [
      { header: 'Элемент номенклатуры', width: 38 },
      { header: 'Каталог', width: 18 },
      ...labels.map((label) => ({ header: label, width: 13 })),
      { header: `Выручка, ${money}`, width: 15 },
      { header: 'Себестоимость', width: 15 },
      { header: 'Валовая прибыль', width: 15 },
      { header: 'Наценка, %', width: 11 },
      { header: 'Доля, %', width: 11 },
      { header: 'Кг', width: 12 },
      { header: 'Упаковок', width: 11 },
      { header: 'CV, %', width: 10 },
      { header: 'ABC', width: 7 },
      { header: 'XYZ', width: 7 },
      { header: 'Тренд, %', width: 11 },
    ],
    rows: report.items.map((it) => [
      it.name,
      it.catalog,
      ...it.values,
      it.revenue,
      it.cost,
      it.profit,
      it.markupPct,
      it.sharePct,
      it.weightKg,
      it.packages,
      it.cv,
      it.abcClass ?? '—',
      it.xyzClass ?? '—',
      it.trendPct,
    ]),
    formats: merge(
      moneyCols(3, L + 5),
      {
        [L + 6]: PCT_FMT,
        [L + 7]: PCT_FMT,
        [L + 8]: QTY_FMT,
        [L + 9]: INT_FMT,
        [L + 10]: PCT_FMT,
        [L + 13]: PCT_FMT,
      }
    ),
  });

  addTable(wb, {
    sheet: 'ABC кривая',
    title: `Накопленная доля выручки · ${period}`,
    note: 'Позиции отсортированы по выручке; накопленная доля считается по верхним 40 позициям — дальше хвост не меняет вывод.',
    columns: [
      { header: 'Элемент номенклатуры', width: 44 },
      { header: `Выручка, ${money}`, width: 16 },
      { header: 'Накоплено, %', width: 15 },
      { header: 'Группа ABC', width: 11 },
    ],
    rows: report.abc.cumulative.map((c) => [c.name, c.value, c.cumPct, c.cls]),
    formats: { 2: MONEY_FMT, 3: PCT_FMT },
  });

  addTable(wb, {
    sheet: 'Матрица ABC-XYZ',
    title: `Матрица 3×3 · ${period}`,
    note: 'Ячейка без позиций — прочерк: подставлять «норму» незачем.',
    columns: [
      { header: 'Ячейка ABC/XYZ', width: 16 },
      { header: 'Позиций', width: 12 },
      { header: `Выручка, ${money}`, width: 16 },
      { header: 'Доля выручки, %', width: 16 },
    ],
    rows: report.matrix.map((cell) => [
      `${cell.abc}/${cell.xyz}`,
      cell.count || null,
      cell.count ? cell.revenue : null,
      cell.count && report.totals.revenue > 0
        ? Math.round((cell.revenue / report.totals.revenue) * 10000) / 100
        : null,
    ]),
    formats: { 2: INT_FMT, 3: MONEY_FMT, 4: PCT_FMT },
  });

  // ---------- Себестоимость по составу ----------
  addTable(wb, {
    sheet: 'Состав себестоимости',
    title: `Теоретическая себестоимость проданного по составу · ${period}`,
    note: report.costBreakdownNote,
    columns: [
      { header: 'Элемент номенклатуры', width: 38 },
      { header: 'Каталог', width: 18 },
      { header: 'Кг продано', width: 12 },
      { header: 'Упаковок', width: 11 },
      { header: `Выручка, ${money}`, width: 15 },
      { header: 'Сырьё прямое', width: 15 },
      { header: 'Сырьё в полуфабрикатах', width: 19 },
      { header: 'Тара', width: 12 },
      { header: 'Итого по составу', width: 17 },
      { header: 'Себестоимость из фасовки', width: 19 },
      { header: 'Расхождение', width: 14 },
      { header: 'Расхождение, %', width: 14 },
      { header: 'Сырьё, %', width: 11 },
      { header: 'Полуфабрикаты, %', width: 14 },
      { header: 'Тара, %', width: 10 },
    ],
    rows: report.costBreakdown.map((c) => [
      c.name,
      c.catalog,
      c.soldKg,
      c.packages,
      c.revenue,
      c.raw,
      c.semi,
      c.tare,
      c.recipeCost,
      c.bookCost,
      c.diff,
      c.diffPct,
      c.shares.raw,
      c.shares.semi,
      c.shares.tare,
    ]),
    formats: merge({ 3: QTY_FMT, 4: INT_FMT }, moneyCols(5, 11), moneyCols(12, 15, PCT_FMT)),
  });

  // ---------- Склад ----------
  const stockQty = (q:Record<string,number>) => Object.entries(q).map(([u,n])=>n+' '+u).join(', ') || '—';
  const stockWs = addTable(wb, {
    sheet: 'Склад',
    title: `Остатки склада · на ${dmy(report.stock.asOf)}`,
    note: `Стоимость = Σ (остаток × средневзвешенная себестоимость). Учтено ${report.stock.tracked} позиций с ненулевым остатком; журнал движения — ${report.stock.movements} операционных дней с ${
      report.stock.firstMovement ? dmy(report.stock.firstMovement) : '—'
    }.`,
    columns: [
      { header: 'Категория сырья', width: 30 },
      { header: `Стоимость, ${money}`, width: 17 },
      { header: 'Остаток (базовые единицы)', width: 20 },
      { header: 'Позиций', width: 11 },
      { header: 'Ниже минимума', width: 14 },
    ],
    rows: report.stock.byCategory.map((c) => [c.name, c.value, stockQty(c.quantities), c.items, c.belowMin || null]),
    totals: ['Итого', report.stock.total, stockQty(report.stock.quantities), report.stock.byCategory.reduce((a, c) => a + c.items, 0), report.stock.belowMin.length],
    formats: { 2: MONEY_FMT, 3: QTY_FMT, 4: INT_FMT, 5: INT_FMT },
  });
  if (report.stock.belowMin.length) {
    stockWs.addRow([]);
    stockWs.addRow(['Позиции ниже минимального остатка']).font = { bold: true };
    for (const item of report.stock.belowMin) {
      const row = stockWs.addRow([item.name, item.qty, item.min, item.unit, item.value]);
      row.getCell(2).numFmt = QTY_FMT;
      row.getCell(3).numFmt = QTY_FMT;
      row.getCell(5).numFmt = MONEY_FMT;
    }
  }

  const agingWs = addTable(wb, {
    sheet: 'Возраст запасов',
    title: `Возраст остатков по партиям · на ${dmy(report.stock.asOf)}`,
    note: 'Стоимость по датам поступления. Отдельно показаны остатки без подтверждённых партий и поступления с будущей датой.',
    columns: [
      { header: 'Категория сырья', width: 30 },
      ...report.stock.aging.buckets.map(b => ({ header: b.label === '60+' ? 'больше 60 дней'
        : b.label.includes('–') ? b.label+' дней' : b.label, width: 19 })),
      { header: `Всего, ${money}`, width: 15 },
    ],
    rows: report.stock.aging.byCategory.map((c) => {
      const sum = Math.round((c.values.reduce((a, b) => a + b, 0) + Number.EPSILON) * 100) / 100;
      return [c.name, ...c.values.map((v) => v || null), sum];
    }),
    totals: [
      'Итого',
      ...report.stock.aging.buckets.map((b) => b.value || null),
      report.stock.aging.allocated,
    ],
    formats: moneyCols(2, report.stock.aging.buckets.length + 2),
  });
  const bucketRow = agingWs.addRow(['Позиций в корзине']);
  bucketRow.getCell(1).font = { bold: true };
  report.stock.aging.buckets.forEach((b, i) => {
    bucketRow.getCell(i + 2).value = b.items;
    bucketRow.getCell(i + 2).alignment = { horizontal: 'right' };
  });

  addTable(wb, {
    sheet: 'Оборачиваемость',
    title: `Движение склада и оборачиваемость · ${period} (${granName})`,
    note: 'Стоимость остатка восстановлена из журнала движений (Σ количество × себестоимость движения). Оборачиваемость = расход ÷ средний остаток; дни = дней в периоде ÷ оборачиваемость. Прочерк — нет движения или средний остаток нулевой.',
    columns: [
      { header: 'Период', width: 14 },
      { header: 'Остаток на начало', width: 17 },
      { header: 'Приход', width: 14 },
      { header: 'Расход', width: 14 },
      { header: 'Остаток на конец', width: 17 },
      { header: 'Средний остаток', width: 16 },
      { header: 'Оборачиваемость, раз', width: 19 },
      { header: 'Дней хранения', width: 16 },
    ],
    rows: report.stock.trend.map((t, i) => {
      const turn = report.stock.turnover[i];
      return [
        t.label,
        t.opening || null,
        t.receipts || null,
        t.writeoffs || null,
        t.closing || null,
        turn?.avgStock ?? null,
        turn?.turns ?? null,
        turn?.days ?? null,
      ];
    }),
    formats: merge(moneyCols(2, 5), { 6: MONEY_FMT, 7: '#,##0.00', 8: '#,##0.0' }),
  });

  // ---------- Закупки ----------
  addTable(wb, {
    sheet: 'Закупки',
    title: `Закупы по проведённым накладным · ${period}`,
    note: 'Цены в накладных без PDV: сумма строки = количество × цена без налога. Отменённые накладные не учитываются.',
    columns: [
      { header: 'Месяц', width: 14 },
      { header: `Сумма без PDV, ${money}`, width: 20 },
      { header: 'Накладных', width: 12 },
      { header: 'Строк', width: 10 },
    ],
    rows: report.purchases.months.map((m) => [m.label, m.net || null, m.docs || null, m.items || null]),
    totals: ['Итого', report.purchases.total, report.purchases.docs, report.purchases.months.reduce((a, m) => a + m.items, 0)],
    formats: { 2: MONEY_FMT, 3: INT_FMT, 4: INT_FMT },
  });

  addTable(wb, {
    sheet: 'Поставщики',
    title: `Закупы по поставщикам · ${period}`,
    columns: [
      { header: 'Поставщик', width: 34 },
      { header: `Сумма без PDV, ${money}`, width: 20 },
      { header: 'Накладных', width: 12 },
      { header: 'Строк', width: 10 },
      { header: 'Доля, %', width: 11 },
    ],
    rows: report.purchases.suppliers.map((s) => [s.name, s.net, s.docs, s.items, s.sharePct]),
    totals: ['Итого', report.purchases.total, report.purchases.docs, null, 100],
    formats: { 2: MONEY_FMT, 3: INT_FMT, 4: INT_FMT, 5: PCT_FMT },
  });

  addTable(wb, {
    sheet: 'Закупки по категориям',
    title: `Закупы по категориям сырья · ${period}`,
    columns: [
      { header: 'Категория', width: 30 },
      { header: `Сумма без PDV, ${money}`, width: 20 },
      { header: 'Накладных', width: 12 },
      { header: 'Доля, %', width: 11 },
    ],
    rows: report.purchases.categories.map((c) => [c.name, c.net, c.docs, c.sharePct]),
    totals: ['Итого', report.purchases.total, null, 100],
    formats: { 2: MONEY_FMT, 3: INT_FMT, 4: PCT_FMT },
  });

  const P = report.purchases.periods.length;
  addTable(wb, {
    sheet: 'Закупочные цены',
    title: `Средняя закупочная цена · ${period} (верхние ${report.purchases.priceTrend.length} позиций по сумме закупок)`,
    note: 'Средняя цена месяца = сумма строк накладных ÷ количество. Прочерк — в этом месяце сырьё не закупали; цену за пустой месяц не достраиваем.',
    columns: [
      { header: 'Сырьё', width: 32 },
      { header: 'Категория', width: 18 },
      { header: 'Ед.', width: 8 },
      ...report.purchases.periods.map((p) => ({ header: `${p.label}, цена`, width: 14 })),
      { header: `Сумма закупок, ${money}`, width: 18 },
    ],
    rows: report.purchases.priceTrend.map((m) => [
      m.name,
      m.category,
      m.unit,
      ...m.points.map((p) => (p.price > 0 ? p.price : null)),
      m.spend,
    ]),
    formats: merge(moneyCols(4, P + 3), { [P + 4]: MONEY_FMT }),
  });

  // ---------- Списания ----------
  addTable(wb, {
    sheet: 'Списания',
    title: `Списания сырья · ${period}`,
    note: 'Списание по доставке проводится общей суммой по документу, поэтому разбивка по причинам грубая: это группировка по типу документа, а не по фактическому расходу ингредиентов.',
    columns: [
      { header: 'Документ-основание', width: 32 },
      { header: `Стоимость, ${money}`, width: 17 },
      { header: 'Количество', width: 14 },
      { header: 'Движений', width: 12 },
      { header: 'Доля, %', width: 11 },
    ],
    rows: report.writeoffs.reasons.map((r) => [r.label, r.cost, r.qty, r.docs, r.sharePct]),
    totals: ['Итого', report.writeoffs.total, null, report.writeoffs.reasons.reduce((a, r) => a + r.docs, 0), 100],
    formats: { 2: MONEY_FMT, 3: QTY_FMT, 4: INT_FMT, 5: PCT_FMT },
  });

  addTable(wb, {
    sheet: 'Списания по периодам',
    title: `Списания по периодам · ${period} (${granName})`,
    columns: [
      { header: 'Период', width: 14 },
      { header: `Стоимость, ${money}`, width: 17 },
      { header: 'Количество', width: 14 },
      { header: 'Движений', width: 12 },
    ],
    rows: report.writeoffs.buckets.map((b) => [b.label, b.cost, b.qty, b.docs]),
    totals: ['Итого', report.writeoffs.total, null, report.writeoffs.buckets.reduce((a, b) => a + b.docs, 0)],
    formats: { 2: MONEY_FMT, 3: QTY_FMT, 4: INT_FMT },
  });

  // ---------- Методика ----------
  const notes = wb.addWorksheet('Методика');
  notes.columns = [{ width: 118 }];
  const lines = [
    `Графики отчётов · ${period} (${granName})`,
    `Фильтры: ${options.storeId ? `магазин #${options.storeId}` : 'все магазины'} · ${
      options.catalogId ? `каталог #${options.catalogId}` : 'все каталоги'
    }`,
    '',
    'Как считаются показатели',
    '• Продажи — сохранённые заказы магазинов по дате доставки; тот же слой метрик, что во вкладках «По позициям», «По месяцам» и в месячной выгрузке.',
    '• Выручка = количество × текущая цена фасовки, себестоимость = количество × текущая себестоимость. Прибыль считается только по позициям с заданной себестоимостью.',
    '• Маржа = прибыль ÷ выручка × 100, наценка = прибыль ÷ себестоимость × 100, food cost = себестоимость ÷ выручка × 100.',
    '• Количество — вес в кг (объём 1 л = 1 кг); у штучной позиции без веса — штуки.',
    '• Цены, себестоимость и масса фасовки берутся текущие: снимков цены по датам нет, поэтому изменение цены пересчитывает и прошлые периоды.',
    '• Предыдущий период — такой же отрезок перед текущим, «прошлый год» — тот же отрезок год назад; ряды выровнены по номеру точки.',
    '• ABC — по выручке (A ≤ 80 % накопленной доли, B ≤ 95 %, C — остальные), XYZ — по коэффициенту вариации выручки между продающими периодами (X ≤ 10 %, Y ≤ 25 %, Z > 25 %).',
    '• Себестоимость по составу: расход брутто = количество в составе ÷ (1 − потери %), на единицу выхода = брутто ÷ выход рецептуры; сырьё — по средневзвешенной себестоимости склада, полуфабрикаты раскрыты рекурсивно.',
    '• Склад, закупки и списания — отдельные запросы к журналу движений и накладным; стоимость остатка восстанавливается из Σ (количество × себестоимость движения).',
    '• Возраст запасов — FIFO по датам прихода накладных: от каждой партии осталось столько, сколько не списано более ранним расходом.',
    '• Прочерк означает «данных нет», а не ноль.',
    '',
    'Графики из техзадания, которые CRM не строит, и почему',
    ...report.unavailable.map((u) => `• ${u.title} (${u.spec}). ${u.reason}`),
  ];
  for (const line of lines) {
    const row = notes.addRow([line]);
    row.getCell(1).alignment = { wrapText: true, vertical: 'top' };
    if (line.startsWith('Графики отчётов')) row.font = { bold: true, size: 13 };
    if (line === 'Как считаются показатели' || line.startsWith('Графики из техзадания')) {
      row.font = { bold: true, size: 11 };
    }
  }

  const buffer = Buffer.from(await wb.xlsx.writeBuffer());
  return { buffer, fileName: `grafiki-${report.from}_${report.to}.xlsx` };
}
