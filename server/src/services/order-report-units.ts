/** Единицы и количество в отчёте-отгрузке (Otpremnica). Общие для живого отчёта и снапшота. */

/** Единица количества в документе: кг/л/шт или порция — как задана база цены в фасовке. */
export type ReportUnit = 'kg' | 'l' | 'kom' | 'porcija';

/** За что указана цена фасовки: кг/л/шт, порция (упаковка) или штука. */
export type PriceBasis = 'unit' | 'portion' | 'piece';

/** Размерность единицы техкарты. */
export type Dimension = 'mass' | 'volume' | 'count';

export function unitOf(dimension: Dimension): ReportUnit {
  if (dimension === 'mass') return 'kg';
  if (dimension === 'volume') return 'l';
  return 'kom';
}

/**
 * Количество в единицах, за которые указана цена фасовки:
 * кг/л (unit, вес/объём), порции (portion, упаковки), штуки (piece).
 */
export function reportQuantity(
  qty: number,
  qtyBase: number,
  priceBasis: PriceBasis,
  dimension: Dimension
): { unit: ReportUnit; qty: number } {
  if (priceBasis === 'portion') return { unit: 'porcija', qty };
  if (priceBasis === 'piece') {
    return { unit: 'kom', qty: dimension === 'count' ? qty * qtyBase : qty };
  }
  return {
    unit: unitOf(dimension),
    qty: dimension === 'count' ? qty * qtyBase : (qty * qtyBase) / 1000,
  };
}
