import type { PoolClient } from 'pg';
import { ApiError } from '../http';

export interface LotPart {
  qty: number;
  price: number;
  supplierBatch?: string;
  expiresOn?: string;
  receivedOn?: string;
  noExpiry?: boolean;
  held?: boolean;
}

export function lotDate(value: unknown): string | undefined {
  if (value == null || value === '') return undefined;
  if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(value) || value.startsWith('0000') ||
      !Number.isFinite(Date.parse(value)) || new Date(value).toISOString().slice(0, 10) !== value) {
    throw new ApiError(400, 'Проверьте дату поступления и срок партии');
  }
  return value;
}

export function lotFields(raw: Record<string, unknown>) {
  if (['held','noExpiry'].some(k => raw[k] != null && typeof raw[k] !== 'boolean')) {
    throw new ApiError(400, 'Проверьте признаки карантина и бессрочности');
  }
  const supplierBatch = typeof raw.supplierBatch === 'string' ? raw.supplierBatch.trim() : '';
  if (supplierBatch.length > 80) throw new ApiError(400, 'Номер серии длиннее 80 символов');
  const expiresOn = lotDate(raw.expiresOn);
  const receivedOn = lotDate(raw.receivedOn);
  if (raw.noExpiry === true && expiresOn) throw new ApiError(400, 'Для бессрочной партии нельзя указать срок');
  return { supplierBatch: supplierBatch || undefined, expiresOn, receivedOn,
    noExpiry: raw.noExpiry === true, held: raw.held === true };
}

export function lotParts(input: unknown): LotPart[] {
  if (!Array.isArray(input) || !input.length || input.length > 100) throw new ApiError(400, 'Нужно от 1 до 100 частей');
  return input.map(raw => {
    if (!raw || typeof raw !== 'object' || !(typeof raw.qty === 'number' && raw.qty > 0 && Number.isFinite(raw.qty)) ||
        !(typeof raw.price === 'number' && raw.price >= 0 && Number.isFinite(raw.price))) {
      throw new ApiError(400, 'У каждой партии нужны положительное количество и цена от нуля');
    }
    return { qty: raw.qty, price: raw.price, ...lotFields(raw) };
  });
}

// Деньги сверяются до пара, количество — без допуска. Не складываем денежные суммы в float.
export async function checkParts(client: PoolClient, parts: LotPart[], qty: number | string,
    amount: number | string, shelfDays: number | null, multiplier = 1) {
  if (shelfDays != null && parts.some(p => p.noExpiry)) {
    throw new ApiError(400, 'Материал имеет норматив годности. Бессрочная партия недопустима');
  }
  const { rows: [s] } = await client.query(`
    select sum(qty)=$2::numeric as quantity, round(sum(qty*price),2)=round($3::numeric*$4::numeric,2) as money
      from jsonb_to_recordset($1::jsonb) p(qty numeric, price numeric)`, [JSON.stringify(parts), qty, amount, multiplier]);
  if (!s.quantity || !s.money) throw new ApiError(409, 'Сверьте количество и сумму всех частей с исходной строкой');
}

export function lotInput(raw: Record<string, unknown>) {
  return { ...lotFields(raw), parts: raw.parts == null ? undefined : lotParts(raw.parts) };
}
