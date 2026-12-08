/** Сравнение листов Google-таблицы между синками: что именно поменялось и где. */

export interface DiffTab {
  name: string;
  rows: string[][];
  width: number;
  links: (number | null)[];
}

export interface StoreRef {
  id: number;
  code: string;
  name: string;
}

export type SheetChangeKind = 'qty' | 'name' | 'cell' | 'tab_added' | 'tab_removed';

export interface SheetChange {
  tabName: string;
  deliveryDate: string | null;
  rowIndex: number | null;
  colIndex: number | null;
  cell: string | null;
  rowLabel: string;
  columnLabel: string;
  kind: SheetChangeKind;
  storeId: number | null;
  packagingId: number | null;
  oldValue: string | null;
  newValue: string | null;
}

const colLetter = (index: number): string => {
  let n = index + 1;
  let s = '';
  while (n > 0) {
    const rem = (n - 1) % 26;
    s = String.fromCharCode(65 + rem) + s;
    n = Math.floor((n - 1) / 26);
  }
  return s;
};

const MONTHS: Record<string, string> = {};
for (let m = 1; m <= 12; m += 1) MONTHS[String(m)] = String(m).padStart(2, '0');

/** Дата доставки из листа: DD.MM в названии + год из строки «Доставка DD.MM.YYYY». */
function tabDate(tab: DiffTab): string | null {
  const name = tab.name.trim().match(/^(\d{1,2})[.,/](\d{1,2})$/);
  if (!name) return null;
  const title = (tab.rows[0] ?? []).join(' ');
  const delivery = title.match(/доставка\s*(\d{1,2})[.\-/](\d{1,2})[.\-/](\d{2,4})/i);
  if (!delivery) return null;
  let year = Number(delivery[3]);
  if (year < 100) year += 2000;
  const month = MONTHS[String(Number(name[2]))];
  if (!month) return null;
  return `${year}-${month}-${String(Number(name[1])).padStart(2, '0')}`;
}

/** Строка заголовков: ищем «Min заказ», как в импорте заказов. */
function headerOf(tab: DiffTab): { row: number; minCol: number } | null {
  for (let r = 0; r < Math.min(10, tab.rows.length); r += 1) {
    const minCol = tab.rows[r].findIndex((v) => /min\.?\s*заказ/i.test(v ?? ''));
    if (minCol >= 0) return { row: r, minCol };
  }
  return null;
}

/** Колонки магазинов: заголовок вида «103» или «Mix 38103». */
function storeColumns(tab: DiffTab, stores: StoreRef[]): Map<number, number> {
  const header = headerOf(tab);
  const map = new Map<number, number>();
  if (!header) return map;
  const byCode = new Map(stores.map((s) => [s.code.trim().toLowerCase(), s.id]));
  const byDigits = new Map<number, number>();
  for (const s of stores) {
    const m = s.code.match(/(\d{3,})$/);
    if (m) byDigits.set(Number(m[1]), s.id);
  }
  const row = tab.rows[header.row];
  for (let c = header.minCol + 1; c < tab.width; c += 1) {
    const label = (row[c] ?? '').trim().toLowerCase();
    const m = label.match(/^(?:mix\s*)?(\d{3,})$/);
    const id = m ? byCode.get(label) ?? byDigits.get(Number(m[1])) : undefined;
    if (id) map.set(c, id);
  }
  return map;
}

const sameCell = (a: string, b: string): boolean => a.trim() === b.trim();
const asNumber = (v: string): number | null => {
  const s = v.trim().replace(/\s+/g, '').replace(',', '.');
  if (!s || !/^-?\d+(\.\d+)?$/.test(s)) return null;
  return Number(s);
};

/**
 * Сравнить старые и новые листы. Возвращает первые `limit` изменений и их общее число.
 * Изменение = ячейка, чьё отображаемое значение отличается (с учётом trim).
 */
export function diffSheetTabs(
  oldTabs: DiffTab[],
  newTabs: DiffTab[],
  stores: StoreRef[],
  limit = 500
): { changes: SheetChange[]; total: number } {
  const oldByName = new Map(oldTabs.map((t) => [t.name, t]));
  const newByName = new Map(newTabs.map((t) => [t.name, t]));
  const changes: SheetChange[] = [];
  let total = 0;
  const push = (c: SheetChange) => {
    total += 1;
    if (changes.length < limit) changes.push(c);
  };

  for (const [name, tab] of newByName) {
    if (!oldByName.has(name)) {
      push({ tabName: name, deliveryDate: tabDate(tab), rowIndex: null, colIndex: null, cell: null,
        rowLabel: name, columnLabel: 'лист', kind: 'tab_added', storeId: null, packagingId: null,
        oldValue: null, newValue: 'новый лист' });
    }
  }
  for (const [name, tab] of oldByName) {
    if (!newByName.has(name)) {
      push({ tabName: name, deliveryDate: tabDate(tab), rowIndex: null, colIndex: null, cell: null,
        rowLabel: name, columnLabel: 'лист', kind: 'tab_removed', storeId: null, packagingId: null,
        oldValue: 'лист удалён', newValue: null });
    }
  }

  for (const [name, next] of newByName) {
    const prev = oldByName.get(name);
    if (!prev) continue;
    const date = tabDate(next) ?? tabDate(prev);
    const storesAt = storeColumns(next, stores);
    const prevStores = storeColumns(prev, stores);
    const header = headerOf(next) ?? headerOf(prev);
    const headerRow = header ? (next.rows[header.row] ?? prev.rows[header.row] ?? []) : [];
    const prevHeaderRow = header ? (prev.rows[header.row] ?? []) : [];
    const rows = Math.max(prev.rows.length, next.rows.length);
    for (let r = 0; r < rows; r += 1) {
      const before = prev.rows[r] ?? [];
      const after = next.rows[r] ?? [];
      const cols = Math.max(before.length, after.length);
      for (let c = 0; c < cols; c += 1) {
        const oldValue = before[c] ?? '';
        const newValue = after[c] ?? '';
        if (sameCell(oldValue, newValue)) continue;
        const storeId = storesAt.get(c) ?? prevStores.get(c) ?? null;
        const oldNum = asNumber(oldValue);
        const newNum = asNumber(newValue);
        const kind: SheetChangeKind =
          storeId != null && oldNum != null && newNum != null ? 'qty' : c === 1 ? 'name' : 'cell';
        push({
          tabName: name,
          deliveryDate: date,
          rowIndex: r,
          colIndex: c,
          cell: `${colLetter(c)}${r + 1}`,
          rowLabel: ((after[1] ?? before[1] ?? '').trim() || `Строка ${r + 1}`).slice(0, 160),
          columnLabel: ((headerRow[c] ?? prevHeaderRow[c] ?? '').trim() || colLetter(c)).slice(0, 80),
          kind,
          storeId,
          packagingId: next.links?.[r] ?? prev.links?.[r] ?? null,
          oldValue: oldValue.slice(0, 160),
          newValue: newValue.slice(0, 160),
        });
      }
    }
  }
  return { changes, total };
}
