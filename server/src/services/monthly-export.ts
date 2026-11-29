/**
 * Месячная выгрузка по номенклатуре — файл Excel в форме кассового отчёта:
 * строка на проданную фасовку со средней ценой, количеством, выручкой,
 * валовой прибылью, наценкой и долей в выручке; внизу — итог.
 *
 * Числа считает тот же salesReport({ by: 'items' }), что и вкладка
 * «По позициям», поэтому экран и файл всегда совпадают. Скидок в CRM нет —
 * колонки «без вычета скидок» повторяют фактические; цены и себестоимость
 * хранятся без PDV, поэтому валовая прибыль уже без НДС.
 */
import ExcelJS from 'exceljs';
import { salesReport, type SalesReportRow } from './sales-report';
import { currencySettings } from './settings';

const MONEY_FMT = '#,##0.00';
const QTY_FMT = '#,##0.000';
const PCT_FMT = '0.00';

export interface MonthlyExportOptions {
  from: string;
  to: string;
  storeId: number | null;
  catalogId: number | null;
}

export interface MonthlyExportFile {
  buffer: Buffer;
  fileName: string;
}

function round2(n: number): number {
  return Math.round((n + Number.EPSILON) * 100) / 100;
}

/** Деньги в пояснениях: 1.337.037,00 — как в интерфейсе. */
function fmtMoney(n: number): string {
  const [int, frac] = Math.abs(n).toFixed(2).split('.');
  const head = int.replace(/\B(?=(\d{3})+(?!\d))/g, '.');
  return `${n < 0 ? '-' : ''}${head},${frac}`;
}

/** Итоговая средняя цена — среднее по строкам, как в исходной форме выгрузки. */
function averagePrice(rows: SalesReportRow[]): number | null {
  let sum = 0;
  let count = 0;
  for (const row of rows) {
    if (row.avgPrice == null) continue;
    sum += row.avgPrice;
    count += 1;
  }
  return count > 0 ? round2(sum / count) : null;
}

function quantityTotal(rows: SalesReportRow[]): number {
  let sum = 0;
  for (const row of rows) {
    if (row.qty != null) sum += row.qty;
  }
  return Math.round((sum + Number.EPSILON) * 1000) / 1000;
}

/** Имя файла: за целый месяц — с YYYY-MM, иначе с обеими датами. */
function fileNameFor(from: string, to: string): string {
  const f = new Date(`${from}T00:00:00Z`);
  const t = new Date(`${to}T00:00:00Z`);
  const lastDay = new Date(Date.UTC(t.getUTCFullYear(), t.getUTCMonth() + 1, 0)).getUTCDate();
  const wholeMonth =
    f.getUTCDate() === 1 &&
    t.getUTCDate() === lastDay &&
    f.getUTCFullYear() === t.getUTCFullYear() &&
    f.getUTCMonth() === t.getUTCMonth();
  return wholeMonth
    ? `mesecna-vygruzka-${from.slice(0, 7)}.xlsx`
    : `mesecna-vygruzka-${from}_${to}.xlsx`;
}

const BORDER = { style: 'thin' as const, color: { argb: 'FFD0D5DD' } };

/** Числовая ячейка: значение, формат и выравнивание вправо; null — прочерк. */
function numberCell(
  ws: ExcelJS.Worksheet,
  row: ExcelJS.Row,
  column: number,
  value: number | null,
  format: string
): void {
  const cell = row.getCell(column);
  if (value == null) {
    cell.value = '—';
    cell.alignment = { horizontal: 'right', vertical: 'top' };
    return;
  }
  cell.value = value;
  cell.numFmt = format;
  cell.alignment = { horizontal: 'right', vertical: 'top' };
}

export async function monthlyExportXlsx(options: MonthlyExportOptions): Promise<MonthlyExportFile> {
  const [report, currency] = await Promise.all([
    // Разрез «monthly»: элемент номенклатуры, количество в кг.
    salesReport({ ...options, by: 'monthly' }),
    currencySettings(),
  ]);
  const money = currency.symbol;
  const rows = report.rows;
  const totals = report.totals;
  const avgTotal = averagePrice(rows);
  const qtyTotal = quantityTotal(rows);

  const wb = new ExcelJS.Workbook();
  wb.creator = 'MIX markt CRM';
  wb.created = new Date();

  const ws = wb.addWorksheet('Выгрузка', {
    views: [{ state: 'frozen', ySplit: 1 }],
  });

  const headers = [
    'Элемент номенклатуры',
    `Средняя цена без вычета скидок, ${money}`,
    `Средняя цена, ${money}`,
    'Количество',
    `Выручка без вычета скидок, ${money}`,
    `Выручка, ${money}`,
    `Валовая прибыль, ${money}`,
    'Наценка, %',
    `Валовая прибыль без НДС, ${money}`,
    'Количество',
    '% от выручки',
  ];
  ws.addRow(headers);
  ws.columns = [
    { width: 46 },
    { width: 17 },
    { width: 15 },
    { width: 12 },
    { width: 17 },
    { width: 15 },
    { width: 16 },
    { width: 11 },
    { width: 17 },
    { width: 19 },
    { width: 12 },
  ];
  ws.autoFilter = 'A1:K1';

  const head = ws.getRow(1);
  head.height = 36;
  head.font = { bold: true, size: 10 };
  head.alignment = { wrapText: true, vertical: 'middle', horizontal: 'center' };
  head.eachCell((cell) => {
    cell.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FFF2F4F7' } };
    cell.border = { top: BORDER, left: BORDER, bottom: BORDER, right: BORDER };
  });

  // Подсказки к неочевидным колонкам прямо в шапке файла.
  ws.getCell('B1').note = 'Скидки в CRM не хранятся — совпадает с фактической ценой.';
  ws.getCell('D1').note = 'Вес в кг (1 л = 1 кг); у штучных без веса — штуки.';
  ws.getCell('I1').note = 'Цены и себестоимость без PDV — прибыль уже без НДС.';
  ws.getCell('J1').note = 'Готовая продукция не ведётся по складскому количеству.';

  for (const item of rows) {
    const row = ws.addRow([
      item.name,
      null,
      null,
      null,
      null,
      null,
      null,
      null,
      null,
      'Без количественного учёта',
      null,
    ]);
    row.getCell(1).alignment = { vertical: 'top', wrapText: false };
    row.getCell(1).border = { bottom: BORDER };
    // Колонки «без вычета скидок» дублируют фактические: скидок в CRM нет.
    numberCell(ws, row, 2, item.avgPrice, MONEY_FMT);
    numberCell(ws, row, 3, item.avgPrice, MONEY_FMT);
    numberCell(ws, row, 4, item.qty, QTY_FMT);
    numberCell(ws, row, 5, item.revenue, MONEY_FMT);
    numberCell(ws, row, 6, item.revenue, MONEY_FMT);
    numberCell(ws, row, 7, item.profit, MONEY_FMT);
    numberCell(ws, row, 8, item.markupPct, PCT_FMT);
    // Цены без PDV — валовая прибыль уже без НДС.
    numberCell(ws, row, 9, item.profit, MONEY_FMT);
    row.getCell(10).alignment = { vertical: 'top' };
    row.getCell(10).border = { bottom: BORDER };
    numberCell(ws, row, 11, item.sharePct, PCT_FMT);
    for (let c = 2; c <= 11; c += 1) {
      row.getCell(c).border = {
        top: undefined,
        left: undefined,
        bottom: BORDER,
        right: undefined,
      };
    }
  }

  const totalRow = ws.addRow([
    'Итого:',
    null,
    null,
    null,
    null,
    null,
    null,
    null,
    null,
    '',
    null,
  ]);
  totalRow.font = { bold: true };
  totalRow.getCell(1).border = { top: BORDER };
  numberCell(ws, totalRow, 2, avgTotal, MONEY_FMT);
  numberCell(ws, totalRow, 3, avgTotal, MONEY_FMT);
  numberCell(ws, totalRow, 4, qtyTotal, QTY_FMT);
  numberCell(ws, totalRow, 5, totals.revenue, MONEY_FMT);
  numberCell(ws, totalRow, 6, totals.revenue, MONEY_FMT);
  numberCell(ws, totalRow, 7, totals.profit, MONEY_FMT);
  numberCell(ws, totalRow, 8, totals.markupPct, PCT_FMT);
  numberCell(ws, totalRow, 9, totals.profit, MONEY_FMT);
  numberCell(ws, totalRow, 11, 100, PCT_FMT);
  for (let c = 1; c <= 11; c += 1) {
    totalRow.getCell(c).border = { top: BORDER };
    totalRow.getCell(c).font = { bold: true };
  }

  // Пояснения — отдельным листом, чтобы не мешать таблице и автофильтру.
  const notes = wb.addWorksheet('Пояснения');
  notes.columns = [{ width: 110 }];
  const dmy = (value: string): string => {
    const [y, m, d] = value.split('-');
    return `${d}.${m}.${y}`;
  };
  const lines = [
    'Как считается месячная выгрузка',
    '',
    `• Период: ${dmy(options.from)} — ${dmy(options.to)}.`,
    '• Строка — элемент номенклатуры: одинаковые названия объединены в одну строку.',
    '• Продажи — сохранённые заказы магазинов за даты доставки выбранного периода.',
    '• Количество — вес отгруженной продукции в кг (объём 1 л = 1 кг); у штучной позиции без веса — штуки.',
    '• Средняя цена — выручка ÷ количество, то есть цена за кг; итоговая — среднее по строкам, как в исходной форме.',
    '• Цены и себестоимость — текущие из фасовок; изменение цены пересчитывает и прошлые периоды.',
    '• Скидки в CRM не хранятся, поэтому средняя цена и выручка «без вычета скидок» совпадают с фактическими.',
    '• Цены и себестоимость в CRM указаны без PDV: валовая прибыль уже без НДС, колонка «Валовая прибыль без НДС» её повторяет.',
    '• Готовая продукция не ведётся по складскому количеству — во второй колонке «Количество» стоит «Без количественного учёта», как в исходной форме.',
    '• Наценка = валовая прибыль ÷ себестоимость × 100. Позиции без себестоимости показаны прочерком в прибыли и не входят в итог прибыли и наценки.',
    '• Итого количество — сумма веса по строкам.',
  ];
  for (const line of lines) {
    const row = notes.addRow([line]);
    row.getCell(1).alignment = { wrapText: true, vertical: 'top' };
    if (line === lines[0]) row.font = { bold: true, size: 13 };
  }

  const missing = rows.filter((row) => row.missingCost);
  if (missing.length) {
    notes.addRow([]);
    const head = notes.addRow(['Позиции без себестоимости (в прибыль не входят)']);
    head.font = { bold: true };
    for (const row of missing) {
      notes.addRow([`• ${row.name} — выручка ${fmtMoney(row.revenue)} ${money}`]);
    }
  }

  const buffer = Buffer.from(await wb.xlsx.writeBuffer());
  return { buffer, fileName: fileNameFor(options.from, options.to) };
}