import test from "node:test";
import assert from "node:assert/strict";
import {
  buildWithdrawalPlannerData,
  calculateWithdrawalPlan,
  createDefaultWithdrawalPlannerSettings,
} from "../src/withdrawal-planner.ts";

const monthStart = (year, month) => new Date(year, month, 1).getTime();
const NOW = monthStart(2026, 3);

function history(count = 6, overrides = {}) {
  return Array.from({ length: count }, (_, index) => {
    const date = new Date(NOW);
    date.setMonth(date.getMonth() - count + index);
    const start = new Date(date.getFullYear(), date.getMonth(), 1).getTime();
    return {
      monthStart: start,
      label: "Month",
      collections: 300_000,
      principalLent: 0,
      cashDisbursed: 0,
      newCustomers: 0,
      interestCollected: 120_000,
      processingFees: 0,
      expenses: 25_000,
      investments: 0,
      scheduledDue: 300_000,
      overdueExposure: 0,
      nonPayingCustomers: 0,
      capitalInRotation: 2_000_000,
      cashInHand: 2_000_000,
      activityCount: 1,
      ...overrides,
    };
  });
}

function plannerData(months = history(), overrides = {}) {
  return {
    history: months,
    internalRolloverSettlements: 0,
    currentCash: 2_000_000,
    currentReceivables: 2_000_000,
    currentRotation: 2_000_000,
    currentCapitalPool: 4_000_000,
    overdueExposure: 0,
    walletReliable: true,
    interestAllocationComplete: true,
    writeOffDataAvailable: false,
    knownWriteOffs: null,
    suspectedFraud: null,
    ...overrides,
  };
}

const settings = {
  currentCapital: 4_000_000,
  minimumCashBufferPct: 5,
  badDebtReservePct: 0,
  collectionRatePct: 100,
  growthRatePct: 0,
  plannedStartOffset: 1,
  startingWithdrawal: 100_000,
  rampStep: 0,
};

test("planner declines to recommend withdrawals with fewer than three completed active months", () => {
  for (const count of [0, 1, 2]) {
    const result = calculateWithdrawalPlan(plannerData(history(count)), settings, "base", NOW);
    assert.equal(result.ready, false);
    assert.equal(result.recommendedStartOffset, null);
  }
});

test("planner does not forecast withdrawals when the last six months have zero real collections", () => {
  const zeroMonths = history(6, { collections: 0, interestCollected: 0, scheduledDue: 0 });
  const result = calculateWithdrawalPlan(plannerData(zeroMonths), settings, "base", NOW);
  assert.equal(result.ready, false);
  assert.match(result.note, /no real cash collections/i);
});

test("planner requires enough reserve and cash before recommending a withdrawal", () => {
  const highRiskData = plannerData(history(6, {
    collections: 100,
    interestCollected: 20,
    scheduledDue: 100,
    capitalInRotation: 1_000_000,
  }), {
    currentCash: 0,
    currentRotation: 1_000_000,
    currentReceivables: 1_000_000,
    currentCapitalPool: 1_000_000,
    overdueExposure: 1_000_000,
  });
  const highRiskSettings = {
    ...settings,
    currentCapital: 1_000_000,
    minimumCashBufferPct: 80,
    badDebtReservePct: 100,
  };
  const result = calculateWithdrawalPlan(highRiskData, highRiskSettings, "conservative", NOW);
  assert.equal(result.ready, true);
  assert.equal(result.earliestSafeOffset, null);
  assert.equal(result.rows.every((row) => row.recommendedWithdrawal === 0), true);
});

test("projection balances collections, expenses, and withdrawal while separating profit from principal", () => {
  const result = calculateWithdrawalPlan(plannerData(), settings, "base", NOW);
  assert.equal(result.ready, true);
  assert.equal(result.earliestSafeOffset, 1);
  assert.equal(result.rows[0].recommendedWithdrawal, 100_000);
  assert.equal(result.rows[0].profitWithdrawal, 95_000);
  assert.equal(result.rows[0].principalWithdrawal, 5_000);
  assert.equal(result.rows[0].remainingCapital, 3_995_000);
  assert.equal(result.firstYearWithdrawals, 1_200_000);
});

test("history builder separates renewal settlements from real cash collections", () => {
  const loan = {
    id: "loan-1",
    customerId: "customer-1",
    startDate: monthStart(2026, 0),
    principalAmount: 10_000,
    totalPayable: 12_000,
    interestAmount: 2_000,
    balanceAmount: 12_000,
    distributedAmount: 9_500,
    status: "RENEWED",
  };
  const renewedLoan = {
    id: "loan-2",
    customerId: "customer-1",
    startDate: monthStart(2026, 1),
    principalAmount: 1_500,
    totalPayable: 1_800,
    interestAmount: 300,
    balanceAmount: 1_800,
    distributedAmount: 1_500,
    status: "ACTIVE",
  };
  const data = buildWithdrawalPlannerData({
    loans: [loan, renewedLoan],
    payments: [
      { id: "regular", loanId: loan.id, paymentDate: monthStart(2026, 1), amountPaid: 1_000, paymentType: "REGULAR" },
      { id: "closure", loanId: loan.id, paymentDate: monthStart(2026, 1), amountPaid: 12_000, paymentType: "RENEWAL_CLOSURE" },
    ],
    customers: [],
    expenses: [],
    investments: [],
    walletOpeningDate: monthStart(2026, 0),
    cashOpeningBalance: 0,
    phonePeOpeningBalance: 0,
    currentCash: 1_000,
    overdueExposure: 0,
    walletReliable: true,
    now: monthStart(2026, 2),
  });
  const february = data.history.find((month) => month.monthStart === monthStart(2026, 1));
  assert.equal(february.collections, 11_500);
  assert.equal(february.cashDisbursed, 0);
  assert.equal(february.rolloverSettlements, 12_000);
  assert.equal(february.cashInHand, 2_000);
  assert.equal(data.internalRolloverSettlements, 12_000);
});

test("default planner settings start conservatively from the estimated current pool", () => {
  const defaults = createDefaultWithdrawalPlannerSettings(plannerData());
  assert.equal(defaults.currentCapital, 4_000_000);
  assert.equal(defaults.minimumCashBufferPct, 10);
  assert.equal(defaults.plannedStartOffset, 10);
});
