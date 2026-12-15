import test from "node:test";
import assert from "node:assert/strict";
import { calculateDashboardSummary, summarizeDueAlerts } from "../src/dashboard-summary.ts";

test("dashboard summary derives route pace, overdue totals, and period comparisons", () => {
  const result = calculateDashboardSummary({
    totals: {
      collectionToday: 4_000,
      pendingAmount: 25_000,
      monthlyRevenue: 24_000,
      previousMonthlyRevenue: 20_000,
      netCashPosition: 32_500,
    },
    dueAlerts: [{ dueAmount: 1_500, dueCount: 3 }, { dueAmount: 700, dueCount: 1 }],
    routeProgresses: { "Monday:Morning": { target: 10_000, collected: 7_500 } },
    weeklyTrend: [{ collection: 8_000 }, { collection: 10_000 }],
  }, "Monday:Morning");

  assert.deepEqual(result, {
    collectedToday: 4_000,
    outstanding: 25_000,
    collectedThisMonth: 24_000,
    currentAmount: 32_500,
    overdueAmount: 2_200,
    overdueCustomerCount: 2,
    dueMarkCount: 4,
    routeTarget: 10_000,
    routeCollected: 7_500,
    routeCollectionRatePercent: 75,
    monthlyChangeAmount: 4_000,
    monthlyChangePercent: 20,
    weeklyChangeAmount: 2_000,
    weeklyChangePercent: 25,
  });
});

test("dashboard summary handles empty, zero-target, null, NaN, and negative source values", () => {
  const result = calculateDashboardSummary({
    totals: {
      collectionToday: null,
      pendingAmount: Number.NaN,
      monthlyRevenue: -5,
      previousMonthlyRevenue: 0,
      netCashPosition: -1_250,
    },
    dueAlerts: [{ dueAmount: "bad", dueCount: null }],
    routeProgresses: { "Tuesday:Evening": { target: 0, collected: 0 } },
    weeklyTrend: [],
  }, "Tuesday:Evening");

  assert.equal(result.collectedToday, 0);
  assert.equal(result.outstanding, 0);
  assert.equal(result.collectedThisMonth, 0);
  assert.equal(result.currentAmount, -1_250);
  assert.equal(result.overdueAmount, 0);
  assert.equal(result.overdueCustomerCount, 0);
  assert.equal(result.routeCollectionRatePercent, null);
  assert.equal(result.monthlyChangePercent, null);
  assert.equal(result.weeklyChangePercent, null);
});

test("dashboard summary preserves partial route collection and reports no percent for an empty comparison period", () => {
  const result = calculateDashboardSummary({
    totals: { monthlyRevenue: 500, previousMonthlyRevenue: 0 },
    routeProgresses: { "Wednesday:Morning": { target: 2_000, collected: 500 } },
    weeklyTrend: [{ collection: 0 }, { collection: 0 }],
  }, "Wednesday:Morning");

  assert.equal(result.routeCollectionRatePercent, 25);
  assert.equal(result.weeklyChangePercent, null);
  assert.equal(result.monthlyChangeAmount, 500);
});

test("due alert totals include the full collection even when the UI list is capped", () => {
  const total = summarizeDueAlerts([
    { dueAmount: 1_000, dueCount: 2 },
    { dueAmount: 500, dueCount: 1 },
    { dueAmount: 0, dueCount: 0 },
    { dueAmount: "bad", dueCount: null },
  ]);
  assert.deepEqual(total, { overdueAmount: 1_500, customerCount: 2, dueMarkCount: 3 });
});
