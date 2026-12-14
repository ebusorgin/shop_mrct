/**
 * Экономика производства: накладные расходы разносятся по дням периода,
 * «в распоряжении» = выручка − сырьё − труд − накладные. Чистый расчёт без БД.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { buildEconomics, type EconomicsInput } from '../src/services/economics-report';

const base = (over: Partial<EconomicsInput> = {}): EconomicsInput => ({
  from: '2026-11-01',
  to: '2026-11-30',
  overheads: {
    rentMonthly: 300,
    electricityMonthly: 0,
    taxesMonthly: 0,
    salaryOtherMonthly: 0,
    otherMonthly: 0,
  },
  salary: 90000,
  hourlyRate: 519.23,
  statsMonths: [{ key: 'm2026-11', revenue: 1000, cost: 400, weightKg: 100, orders: 10 }],
  laborMonths: [{ key: '2026-11', laborHours: 10, laborCost: 100 }],
  missingRevenue: 0,
  laborPositions: 5,
  laborWithHours: 5,
  ...over,
});

test('полный месяц: накладные целиком, деньги в распоряжении', () => {
  const r = buildEconomics(base());
  assert.equal(r.totals.revenue, 1000);
  assert.equal(r.totals.materials, 400);
  assert.equal(r.totals.labor, 100);
  assert.equal(r.totals.overhead, 300);
  assert.equal(r.totals.contribution, 500);
  assert.equal(r.totals.fullCost, 800);
  assert.equal(r.totals.available, 200);
  assert.equal(r.totals.marginPct, 20);
  assert.deepEqual(r.totals.perKg, { fullCost: 8, overhead: 3, available: 2, labor: 1 });
  assert.equal(r.months[0].days, 30);
});

test('частичный месяц: расходы разнесены пропорционально дням', () => {
  const r = buildEconomics(base({ from: '2026-11-16', to: '2026-11-30' }));
  assert.equal(r.months[0].days, 15);
  assert.equal(r.totals.overhead, 150);
  assert.equal(r.totals.available, 350);
  assert.equal(r.totals.marginPct, 35);
});

test('два месяца: накладные суммируются по каждому месяцу', () => {
  const r = buildEconomics(
    base({
      from: '2026-11-01',
      to: '2026-12-31',
      statsMonths: [
        { key: 'm2026-11', revenue: 1000, cost: 400, weightKg: 100, orders: 10 },
        { key: 'm2026-12', revenue: 2000, cost: 800, weightKg: 200, orders: 20 },
      ],
      laborMonths: [
        { key: '2026-11', laborHours: 10, laborCost: 100 },
        { key: '2026-12', laborHours: 20, laborCost: 200 },
      ],
    })
  );
  assert.equal(r.totals.revenue, 3000);
  assert.equal(r.totals.overhead, 600);
  assert.equal(r.totals.fullCost, 2100);
  assert.equal(r.totals.available, 900);
  assert.equal(r.totals.laborHours, 30);
  assert.equal(r.totals.orders, 30);
  assert.equal(r.totals.weightKg, 300);
  assert.equal(r.months.length, 2);
});

test('зарплата не задана: часы есть, стоимость труда 0', () => {
  const r = buildEconomics(
    base({ salary: 0, hourlyRate: 0, laborMonths: [{ key: '2026-11', laborHours: 10, laborCost: 0 }] })
  );
  assert.equal(r.totals.labor, 0);
  assert.equal(r.totals.laborHours, 10);
  assert.equal(r.totals.available, 300);
});

test('копейки: частичное разнесение округляется до сотых', () => {
  const r = buildEconomics(
    base({
      from: '2026-11-21',
      to: '2026-11-30',
      overheads: { ...base().overheads, rentMonthly: 100, electricityMonthly: 0 },
      statsMonths: [{ key: 'm2026-11', revenue: 100, cost: 0, weightKg: 1, orders: 1 }],
      laborMonths: [{ key: '2026-11', laborHours: 0, laborCost: 0 }],
    })
  );
  assert.equal(r.months[0].days, 10);
  assert.equal(r.totals.overhead, 33.33);
  assert.equal(r.totals.available, 66.67);
});

test('статьи расходов и покрытие отдаются для интерфейса', () => {
  const r = buildEconomics(
    base({
      missingRevenue: 55.5,
      laborPositions: 7,
      laborWithHours: 5,
      overheads: {
        rentMonthly: 300,
        electricityMonthly: 100,
        taxesMonthly: 50,
        salaryOtherMonthly: 200,
        otherMonthly: 25,
      },
    })
  );
  assert.equal(r.overheads.monthlyTotal, 675);
  assert.deepEqual(
    r.overheads.categories.map((c) => [c.key, c.total]),
    [
      ['rent', 300],
      ['electricity', 100],
      ['taxes', 50],
      ['salaryOther', 200],
      ['other', 25],
    ]
  );
  assert.deepEqual(r.coverage, { missingRevenue: 55.5, laborPositions: 7, laborWithHours: 5 });
});
