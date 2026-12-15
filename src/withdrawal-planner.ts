import { getLoanPrincipalAmount, getRenewalCashMovement, isCashCollectionPayment, isRealCollectionPayment, toMillis } from "./business-logic.ts";
import { calculateLoanOverdue } from "./overdue-calculation.ts";

export type PlannerHistoryMonth = {
  monthStart: number;
  label: string;
  collections: number;
  rolloverSettlements: number;
  principalLent: number;
  cashDisbursed: number;
  newCustomers: number;
  interestCollected: number | null;
  processingFees: number;
  expenses: number;
  investments: number;
  scheduledDue: number;
  overdueExposure: number;
  nonPayingCustomers: number;
  capitalInRotation: number;
  cashInHand: number | null;
  activityCount: number;
};

export type WithdrawalPlannerData = {
  history: PlannerHistoryMonth[];
  internalRolloverSettlements: number;
  currentCash: number;
  currentReceivables: number;
  currentRotation: number;
  currentCapitalPool: number;
  overdueExposure: number;
  walletReliable: boolean;
  interestAllocationComplete: boolean;
  writeOffDataAvailable: boolean;
  knownWriteOffs: number | null;
  suspectedFraud: number | null;
};

export type WithdrawalScenario = "conservative" | "base" | "optimistic";

export type WithdrawalPlannerSettings = {
  currentCapital: number;
  minimumCashBufferPct: number;
  badDebtReservePct: number;
  collectionRatePct: number;
  growthRatePct: number;
  plannedStartOffset: number;
  startingWithdrawal: number;
  rampStep: number;
};

export type WithdrawalPlanRow = {
  monthStart: number;
  label: string;
  projectedCollections: number;
  projectedLending: number;
  projectedProfit: number;
  badDebtReserve: number;
  capitalInRotation: number;
  cashBuffer: number;
  recommendedWithdrawal: number;
  profitWithdrawal: number;
  principalWithdrawal: number;
  cumulativeWithdrawn: number;
  remainingCapital: number;
  status: "safe" | "caution" | "not-yet";
  reason: string;
};

export type WithdrawalPlannerResult = {
  ready: boolean;
  note: string;
  usableMonths: number;
  weightedMonthlyProfit3: number;
  weightedMonthlyProfit6: number;
  collectionEfficiencyPct: number;
  capitalAtRisk: number;
  earliestSafeOffset: number | null;
  recommendedStartOffset: number | null;
  firstYearWithdrawals: number;
  rows: WithdrawalPlanRow[];
};

const PLAN_MONTHS = 24;

function safeNumber(value: unknown): number {
  const number = Number(value);
  return Number.isFinite(number) ? number : 0;
}

function clamp(value: number, min: number, max: number): number {
  return Math.min(max, Math.max(min, Number.isFinite(value) ? value : min));
}

function monthStartOf(ts: number): number {
  const date = new Date(ts);
  return new Date(date.getFullYear(), date.getMonth(), 1).getTime();
}

function average(months: PlannerHistoryMonth[], select: (month: PlannerHistoryMonth) => number): number {
  return months.length ? months.reduce((sum, month) => sum + select(month), 0) / months.length : 0;
}

function weightedAverage(months: PlannerHistoryMonth[], select: (month: PlannerHistoryMonth) => number): number {
  const lastThree = months.slice(-3);
  const lastSix = months.slice(-6);
  return average(lastThree, select) * (lastSix.length >= 3 ? 0.65 : 0.5)
    + average(lastSix, select) * (lastSix.length >= 3 ? 0.35 : 0.5);
}

function makeMonthLabel(ts: number): string {
  return new Date(ts).toLocaleDateString("en-IN", { month: "short", year: "numeric" });
}

function roundRupees(value: number): number {
  return Math.round(Math.max(0, Number.isFinite(value) ? value : 0));
}

export type WithdrawalPlannerBuildInput = {
  loans: (Record<string, any> & { id: string; customerId: string; startDate: number; principalAmount: number; totalPayable: number; balanceAmount: number; status: string })[];
  payments: (Record<string, any> & { loanId: string; paymentDate: number; amountPaid: number })[];
  customers: (Record<string, any> & { id: string; createdAt?: number })[];
  expenses: (Record<string, any> & { date: number; amount: number })[];
  investments: (Record<string, any> & { date: number; amount: number })[];
  walletOpeningDate: unknown;
  cashOpeningBalance: number;
  phonePeOpeningBalance: number;
  currentCash: number;
  overdueExposure: number;
  walletReliable: boolean;
  now?: number;
};

function asTimestamp(value: unknown): number {
  return toMillis(value);
}

function startOfMonthTimestamp(value: number): number {
  const date = new Date(value);
  return new Date(date.getFullYear(), date.getMonth(), 1).getTime();
}

function addMonths(value: number, amount: number): number {
  const date = new Date(value);
  date.setMonth(date.getMonth() + amount);
  return date.getTime();
}

function formatMonth(value: number): string {
  return new Date(value).toLocaleDateString("en-IN", { month: "short", year: "numeric" });
}

/** Build the planner's compact month history from the Analytics snapshot. */
export function buildWithdrawalPlannerData(input: WithdrawalPlannerBuildInput): WithdrawalPlannerData {
  const now = input.now ?? Date.now();
  const firstEvent = [
    ...input.loans.map((loan) => asTimestamp(loan.startDate ?? loan.start_date)),
    ...input.payments.map((payment) => asTimestamp(payment.paymentDate ?? payment.payment_date ?? payment.date)),
    ...input.customers.map((customer) => asTimestamp(customer.createdAt ?? customer.created_at)),
    ...input.expenses.map((expense) => asTimestamp(expense.date)),
    ...input.investments.map((investment) => asTimestamp(investment.date)),
  ].filter((value) => value > 0).reduce((earliest, value) => Math.min(earliest, value), now);
  const firstMonth = startOfMonthTimestamp(firstEvent);
  const currentMonth = startOfMonthTimestamp(now);
  const history: PlannerHistoryMonth[] = [];
  const monthByStart = new Map<number, PlannerHistoryMonth>();
  for (let monthStart = firstMonth; monthStart <= currentMonth; monthStart = addMonths(monthStart, 1)) {
    const month: PlannerHistoryMonth = {
      monthStart,
      label: formatMonth(monthStart),
      collections: 0,
      rolloverSettlements: 0,
      principalLent: 0,
      cashDisbursed: 0,
      newCustomers: 0,
      interestCollected: 0,
      processingFees: 0,
      expenses: 0,
      investments: 0,
      scheduledDue: 0,
      overdueExposure: 0,
      nonPayingCustomers: 0,
      capitalInRotation: 0,
      cashInHand: null,
      activityCount: 0,
    };
    history.push(month);
    monthByStart.set(monthStart, month);
  }

  const loansById = new Map(input.loans.map((loan) => [loan.id, loan]));
  const internalRolloverSettlements = input.payments
    .filter((payment) => (payment.paymentType ?? payment.payment_type ?? payment.type) === "RENEWAL_CLOSURE")
    .reduce((sum, payment) => sum + Math.max(0, safeNumber(payment.amountPaid ?? payment.amount_paid ?? payment.amount)), 0);
  const paymentsByLoanId = new Map<string, WithdrawalPlannerBuildInput["payments"]>();
  const nonPayingByMonth = new Map<number, Set<string>>();
  let interestAllocationComplete = true;
  input.payments.forEach((payment) => {
    const paymentDate = asTimestamp(payment.paymentDate ?? payment.payment_date ?? payment.date);
    if (!paymentDate) return;
    const month = monthByStart.get(startOfMonthTimestamp(paymentDate));
    const kind = payment.paymentType ?? payment.payment_type ?? payment.type;
    if (kind === "DUE") {
      if (month) month.activityCount += 1;
    }
    const list = paymentsByLoanId.get(payment.loanId) ?? [];
    list.push(payment);
    paymentsByLoanId.set(payment.loanId, list);
    if (!month) return;
    if (kind === "RENEWAL_CLOSURE") {
      month.rolloverSettlements += Math.max(0, safeNumber(payment.amountPaid ?? payment.amount_paid ?? payment.amount));
      month.activityCount += 1;
      return;
    }
    if (!isCashCollectionPayment(payment)) return;
    const amount = Math.max(0, safeNumber(payment.amountPaid ?? payment.amount_paid ?? payment.amount));
    month.collections += amount;
    month.activityCount += 1;
    const loan = loansById.get(payment.loanId);
    const principal = Math.max(0, getLoanPrincipalAmount(loan as any));
    const totalPayable = Math.max(0, safeNumber(loan?.totalPayable ?? loan?.total_payable));
    const savedInterest = loan?.interestAmount ?? loan?.interest_amount;
    const interest = savedInterest === undefined || savedInterest === null
      ? Math.max(0, totalPayable - principal)
      : Math.max(0, safeNumber(savedInterest));
    if (!loan || totalPayable <= 0 || principal <= 0) {
      interestAllocationComplete = false;
      month.interestCollected = null;
    } else if (month.interestCollected !== null) {
      month.interestCollected += amount * clamp(interest / totalPayable, 0, 0.5);
    }
  });

  input.loans.forEach((loan) => {
    const startDate = asTimestamp(loan.startDate ?? loan.start_date ?? loan.date ?? loan.createdAt);
    const monthStart = monthByStart.get(startOfMonthTimestamp(startDate));
    const principal = Math.max(0, safeNumber(loan.principalAmount ?? loan.principal_amount ?? loan.loanAmount ?? loan.amount));
    const cashDisbursed = Math.max(0, safeNumber(loan.distributedAmount ?? loan.disbursedAmount ?? loan.distributed_amount ?? loan.netAmount ?? loan.amountAfterFee ?? principal));
    const totalPayable = Math.max(0, safeNumber(loan.totalPayable ?? loan.total_payable));
    if (monthStart) {
      monthStart.principalLent += principal;
      monthStart.cashDisbursed += cashDisbursed;
      monthStart.processingFees += Math.max(0, principal - cashDisbursed);
      monthStart.activityCount += 1;
    }

    if (startDate <= 0 || principal <= 0 || totalPayable <= 0) return;
    const weeklyAmount = Math.max(1, Math.round(principal / 10));
    const maxInstallments = Math.ceil(totalPayable / weeklyAmount);
    const loanPayments = paymentsByLoanId.get(loan.id) ?? [];
    const settledPayments = loanPayments
      .filter((payment) => isRealCollectionPayment(payment))
      .map((payment) => ({ date: asTimestamp(payment.paymentDate ?? payment.payment_date ?? payment.date), amount: Math.max(0, safeNumber(payment.amountPaid ?? payment.amount_paid ?? payment.amount)) }))
      .filter((payment) => payment.date > 0)
      .sort((a, b) => a.date - b.date);
    let settled = 0;
    let paidOffAt = 0;
    settledPayments.forEach((payment) => {
      settled += payment.amount;
      if (!paidOffAt && settled >= totalPayable) paidOffAt = payment.date;
    });
    for (let installment = 1; installment <= maxInstallments; installment += 1) {
      const dueDate = startDate + installment * 7 * 24 * 60 * 60 * 1000;
      if (dueDate > now || (paidOffAt > 0 && dueDate > paidOffAt)) break;
      const dueMonth = monthByStart.get(startOfMonthTimestamp(dueDate));
      if (dueMonth) {
        dueMonth.scheduledDue += Math.min(weeklyAmount, Math.max(0, totalPayable - (installment - 1) * weeklyAmount));
      }
    }

    for (const month of history) {
      if (month.monthStart < startOfMonthTimestamp(startDate)) continue;
      const asOf = Math.min(now, addMonths(month.monthStart, 1) - 1);
      let paidToDate = 0;
      loanPayments.forEach((payment) => {
        const paymentDate = asTimestamp(payment.paymentDate ?? payment.payment_date ?? payment.date);
        if (paymentDate > asOf) return;
        if (isRealCollectionPayment(payment)) {
          paidToDate += Math.max(0, safeNumber(payment.amountPaid ?? payment.amount_paid ?? payment.amount));
        }
      });
      const historicalBalance = Math.max(0, totalPayable - paidToDate);
      const overdue = calculateLoanOverdue(
        { ...loan, balanceAmount: historicalBalance } as any,
        loanPayments as any[],
        asOf
      );
      month.overdueExposure += overdue.dueAmount;
      month.capitalInRotation += historicalBalance * clamp(principal / totalPayable, 0, 1);
      if (overdue.dueCount > 0) {
        const customers = nonPayingByMonth.get(month.monthStart) ?? new Set<string>();
        customers.add(loan.customerId);
        nonPayingByMonth.set(month.monthStart, customers);
      }
    }
  });

  input.customers.forEach((customer) => {
    const createdAt = asTimestamp(customer.createdAt ?? customer.created_at);
    const month = createdAt ? monthByStart.get(startOfMonthTimestamp(createdAt)) : undefined;
    if (month) {
      month.newCustomers += 1;
      month.activityCount += 1;
    }
  });
  input.expenses.forEach((expense) => {
    const date = asTimestamp(expense.date);
    const month = date ? monthByStart.get(startOfMonthTimestamp(date)) : undefined;
    if (month) {
      month.expenses += Math.max(0, safeNumber(expense.amount));
      month.activityCount += 1;
    }
  });
  input.investments.forEach((investment) => {
    const date = asTimestamp(investment.date);
    const month = date ? monthByStart.get(startOfMonthTimestamp(date)) : undefined;
    if (month) {
      month.investments += Math.max(0, safeNumber(investment.amount));
      month.activityCount += 1;
    }
  });
  history.forEach((month) => {
    month.nonPayingCustomers = nonPayingByMonth.get(month.monthStart)?.size ?? 0;
  });

  history.forEach((month) => {
    const renewalMovement = getRenewalCashMovement(month.cashDisbursed, month.rolloverSettlements);
    month.collections += renewalMovement.collected;
    month.cashDisbursed = renewalMovement.distributed;
  });

  const walletOpeningDate = asTimestamp(input.walletOpeningDate);
  let walletCash = safeNumber(input.cashOpeningBalance) + safeNumber(input.phonePeOpeningBalance);
  for (const month of history) {
    const monthEnd = addMonths(month.monthStart, 1) - 1;
    if (monthEnd < walletOpeningDate) continue;
    const received = input.payments
      .filter((payment) => {
        const date = asTimestamp(payment.paymentDate ?? payment.payment_date ?? payment.date);
        return date >= walletOpeningDate && date >= month.monthStart && date <= monthEnd && isCashCollectionPayment(payment);
      })
      .reduce((sum, payment) => sum + Math.max(0, safeNumber(payment.amountPaid ?? payment.amount_paid ?? payment.amount)), 0);
    const rolloverSettlements = input.payments
      .filter((payment) => {
        const date = asTimestamp(payment.paymentDate ?? payment.payment_date ?? payment.date);
        const kind = payment.paymentType ?? payment.payment_type ?? payment.type;
        return kind === "RENEWAL_CLOSURE" && date >= walletOpeningDate && date >= month.monthStart && date <= monthEnd;
      })
      .reduce((sum, payment) => sum + Math.max(0, safeNumber(payment.amountPaid ?? payment.amount_paid ?? payment.amount)), 0);
    const disbursed = input.loans
      .filter((loan) => {
        const date = asTimestamp(loan.startDate ?? loan.start_date ?? loan.date ?? loan.createdAt);
        return date >= walletOpeningDate && date >= month.monthStart && date <= monthEnd;
      })
      .reduce((sum, loan) => sum + Math.max(0, safeNumber(loan.distributedAmount ?? loan.disbursedAmount ?? loan.distributed_amount ?? loan.netAmount ?? loan.amountAfterFee ?? loan.amount)), 0);
    const spent = input.expenses
      .filter((expense) => {
        const date = asTimestamp(expense.date);
        return date >= walletOpeningDate && date >= month.monthStart && date <= monthEnd;
      })
      .reduce((sum, expense) => sum + Math.max(0, safeNumber(expense.amount)), 0);
    const added = input.investments
      .filter((investment) => {
        const date = asTimestamp(investment.date);
        return date >= walletOpeningDate && date >= month.monthStart && date <= monthEnd;
      })
      .reduce((sum, investment) => sum + Math.max(0, safeNumber(investment.amount)), 0);
    walletCash += received + rolloverSettlements + added - disbursed - spent;
    month.cashInHand = Math.round(walletCash);
  }

  const currentReceivables = input.loans
    .filter((loan) => loan.status === "ACTIVE")
    .reduce((sum, loan) => sum + Math.max(0, safeNumber(loan.balanceAmount ?? loan.balance_amount)), 0);
  const currentRotation = input.loans
    .filter((loan) => loan.status === "ACTIVE")
    .reduce((sum, loan) => {
      const principal = Math.max(0, safeNumber(loan.principalAmount ?? loan.principal_amount ?? loan.loanAmount ?? loan.amount));
      const total = Math.max(0, safeNumber(loan.totalPayable ?? loan.total_payable));
      return sum + Math.max(0, safeNumber(loan.balanceAmount ?? loan.balance_amount)) * (total > 0 ? clamp(principal / total, 0, 1) : 1);
    }, 0);
  const currentCash = safeNumber(input.currentCash);
  return {
    history,
    internalRolloverSettlements,
    currentCash,
    currentReceivables,
    currentRotation,
    currentCapitalPool: Math.max(0, currentCash + currentRotation),
    overdueExposure: Math.max(0, safeNumber(input.overdueExposure)),
    walletReliable: input.walletReliable,
    interestAllocationComplete,
    writeOffDataAvailable: false,
    knownWriteOffs: null,
    suspectedFraud: null,
  };
}

function operatingPreview(
  index: number,
  state: { cash: number; rotation: number },
  context: {
    monthlyDue: number;
    monthlyLending: number;
    monthlyExpenses: number;
    collectionRate: number;
    interestShare: number;
    processingFeeRate: number;
    disbursementRatio: number;
    growthRate: number;
    reserveRate: number;
    cashFloor: number;
    rotationFloor: number;
  },
  withdrawal: number
) {
  const growth = Math.pow(1 + context.growthRate, index);
  const collections = context.monthlyDue * growth * context.collectionRate;
  const expenses = context.monthlyExpenses * growth;
  const estimatedProfit = collections * context.interestShare
    + context.monthlyLending * growth * context.processingFeeRate;
  const principalRecovered = Math.min(state.rotation, collections * Math.max(0, 1 - context.interestShare));
  const cashBeforeLending = state.cash + collections - expenses;
  const plannedLending = Math.max(0, context.monthlyLending * growth);
  const riskBeforeLending = Math.max(0, state.rotation - principalRecovered) * context.reserveRate;
  const maxFundedPrincipal = Math.max(
    0,
    (cashBeforeLending - context.cashFloor - riskBeforeLending - withdrawal) / Math.max(0.01, context.disbursementRatio)
  );
  const lending = Math.min(plannedLending, maxFundedPrincipal);
  const rotation = Math.max(0, state.rotation - principalRecovered + lending);
  const cashBeforeWithdrawal = cashBeforeLending - lending * context.disbursementRatio;
  const badDebtReserve = rotation * context.reserveRate;
  const cash = cashBeforeWithdrawal - withdrawal;
  const capital = cash + rotation;
  const reserveAndBufferOk = cash >= context.cashFloor + badDebtReserve;
  const rotationOk = rotation >= context.rotationFloor;
  const capitalOk = capital >= context.cashFloor + badDebtReserve + context.rotationFloor;
  return {
    collections: roundRupees(collections),
    expenses: roundRupees(expenses),
    lending: roundRupees(lending),
    profit: roundRupees(estimatedProfit - expenses),
    reserve: roundRupees(badDebtReserve),
    rotation: roundRupees(rotation),
    cash: Math.round(cash),
    capital: Math.round(capital),
    safe: reserveAndBufferOk && rotationOk && capitalOk,
    reserveAndBufferOk,
    rotationOk,
    capitalOk,
    plannedLending,
  };
}

export function createDefaultWithdrawalPlannerSettings(data: WithdrawalPlannerData): WithdrawalPlannerSettings {
  const fullMonths = data.history.slice(0, -1);
  const lastSix = fullMonths.slice(-6);
  const lastThree = lastSix.slice(-3);
  const historicalScheduled = lastThree.reduce((sum, month) => sum + month.scheduledDue, 0);
  const historicalCollected = lastThree.reduce((sum, month) => sum + month.collections, 0);
  const collectionRate = historicalScheduled > 0
    ? historicalCollected / historicalScheduled
    : historicalCollected > 0 ? 1 : 0.75;
  const reserveRate = data.currentReceivables > 0
    ? data.overdueExposure / data.currentReceivables
    : 0;
  const profits = lastSix.map((month) => (month.interestCollected ?? 0) + month.processingFees - month.expenses);
  const older = profits.slice(0, Math.max(0, profits.length - 3));
  const recent = profits.slice(-3);
  const olderAverage = older.length ? older.reduce((sum, value) => sum + value, 0) / older.length : 0;
  const recentAverage = recent.length ? recent.reduce((sum, value) => sum + value, 0) / recent.length : 0;
  const growthRatePct = olderAverage > 0
    ? clamp(((recentAverage / olderAverage) - 1) * (3 / Math.max(1, recent.length)), -5, 5)
    : 0;
  return {
    currentCapital: roundRupees(data.currentCapitalPool),
    minimumCashBufferPct: 10,
    badDebtReservePct: clamp(reserveRate * 100, 0, 100),
    collectionRatePct: clamp(collectionRate * 100, 0, 100),
    growthRatePct,
    plannedStartOffset: 10,
    startingWithdrawal: 100000,
    rampStep: 100000,
  };
}

export function calculateWithdrawalPlan(
  data: WithdrawalPlannerData | null | undefined,
  settings: WithdrawalPlannerSettings,
  scenario: WithdrawalScenario = "conservative",
  now = Date.now()
): WithdrawalPlannerResult {
  const empty: WithdrawalPlannerResult = {
    ready: false,
    note: "Not enough data: at least three completed months are required.",
    usableMonths: 0,
    weightedMonthlyProfit3: 0,
    weightedMonthlyProfit6: 0,
    collectionEfficiencyPct: 0,
    capitalAtRisk: 0,
    earliestSafeOffset: null,
    recommendedStartOffset: null,
    firstYearWithdrawals: 0,
    rows: [],
  };
  if (!data || !Array.isArray(data.history)) return empty;

  const currentMonth = monthStartOf(now);
  const completeHistory = data.history.filter((month) => month.monthStart < currentMonth);
  const usableMonths = completeHistory.filter((month) => month.activityCount > 0).length;
  if (usableMonths < 3) {
    return { ...empty, usableMonths, capitalAtRisk: roundRupees(data.overdueExposure + (data.suspectedFraud ?? 0)) };
  }

  const lastSix = completeHistory.slice(-6);
  const lastThree = completeHistory.slice(-3);
  const profitOf = (month: PlannerHistoryMonth) => (month.interestCollected ?? 0) + month.processingFees - month.expenses;
  const monthlyProfit3 = average(lastThree, profitOf);
  const monthlyProfit6 = average(lastSix, profitOf);
  const totalRecentCollections = lastSix.reduce((sum, month) => sum + month.collections, 0);
  const collectionEfficiencyPct = lastThree.reduce((sum, month) => sum + month.collections, 0)
    / Math.max(1, lastThree.reduce((sum, month) => sum + month.scheduledDue, 0)) * 100;
  const capitalAtRisk = roundRupees(data.overdueExposure + (data.knownWriteOffs ?? 0) + (data.suspectedFraud ?? 0));

  if (!data.interestAllocationComplete) {
    return {
      ...empty,
      note: "Not enough data: some payments cannot be split into principal and interest from the saved loan records.",
      usableMonths,
      weightedMonthlyProfit3: roundRupees(monthlyProfit3),
      weightedMonthlyProfit6: roundRupees(monthlyProfit6),
      collectionEfficiencyPct: roundRupees(collectionEfficiencyPct),
      capitalAtRisk,
    };
  }

  if (totalRecentCollections <= 0) {
    return {
      ...empty,
      note: "Not enough data: no real cash collections were recorded in the last six completed months.",
      usableMonths,
      weightedMonthlyProfit3: roundRupees(monthlyProfit3),
      weightedMonthlyProfit6: roundRupees(monthlyProfit6),
      collectionEfficiencyPct: roundRupees(collectionEfficiencyPct),
      capitalAtRisk,
    };
  }

  const weightedMonthlyDue = weightedAverage(lastSix, (month) => month.scheduledDue || month.collections);
  const weightedMonthlyCollections = weightedAverage(lastSix, (month) => month.collections);
  const weightedMonthlyLending = weightedAverage(lastSix, (month) => month.principalLent);
  const weightedMonthlyExpenses = weightedAverage(lastSix, (month) => month.expenses);
  const collectedLastSix = lastSix.reduce((sum, month) => sum + month.collections, 0);
  const interestLastSix = lastSix.reduce((sum, month) => sum + (month.interestCollected ?? 0), 0);
  const principalLastSix = lastSix.reduce((sum, month) => sum + month.principalLent, 0);
  const feeLastSix = lastSix.reduce((sum, month) => sum + month.processingFees, 0);
  const cashDisbursedLastSix = lastSix.reduce((sum, month) => sum + month.cashDisbursed, 0);
  const interestShare = collectedLastSix > 0 ? clamp(interestLastSix / collectedLastSix, 0, 0.5) : 0;
  const processingFeeRate = principalLastSix > 0 ? clamp(feeLastSix / principalLastSix, 0, 0.2) : 0;
  const disbursementRatio = principalLastSix > 0 ? clamp(cashDisbursedLastSix / principalLastSix, 0.5, 1) : 1;
  const observedRate = weightedMonthlyDue > 0 ? clamp(weightedMonthlyCollections / weightedMonthlyDue, 0, 1.5) : 1;
  const configuredRate = clamp(settings.collectionRatePct / 100, 0, 1.5);
  const configuredGrowth = clamp(settings.growthRatePct / 100, -0.1, 0.1);
  const reserveRate = clamp(settings.badDebtReservePct / 100, 0, 1) * (scenario === "conservative" ? 1.5 : scenario === "optimistic" ? 0.75 : 1);
  const cashFloor = Math.max(0, settings.currentCapital) * clamp(settings.minimumCashBufferPct / 100, 0, 0.8);
  const maxCapital = Math.max(0, settings.currentCapital);
  const initialCash = Math.max(0, Math.min(maxCapital, data.currentCash));
  const initialRotation = Math.max(0, maxCapital - initialCash);
  const rotationFloor = Math.min(initialRotation, Math.max(0, weightedMonthlyLending * 2));
  const bestThreeCollections = [...lastSix].sort((a, b) => b.collections - a.collections).slice(0, 3);
  const bestThreeLending = [...lastSix].sort((a, b) => b.principalLent - a.principalLent).slice(0, 3);
  const bestThreeProfit = [...lastSix].sort((a, b) => profitOf(b) - profitOf(a)).slice(0, 3);
  const optimisticDue = average(bestThreeCollections, (month) => month.scheduledDue || month.collections);
  const optimisticLending = average(bestThreeLending, (month) => month.principalLent);
  const optimisticExpenses = average(bestThreeProfit, (month) => month.expenses);

  const scenarioContext = {
    monthlyDue: scenario === "optimistic" ? Math.max(weightedMonthlyDue, optimisticDue) : weightedMonthlyDue,
    monthlyLending: scenario === "optimistic" ? Math.max(weightedMonthlyLending, optimisticLending) : weightedMonthlyLending,
    monthlyExpenses: scenario === "optimistic" ? Math.min(weightedMonthlyExpenses, optimisticExpenses) : weightedMonthlyExpenses,
    collectionRate: scenario === "conservative"
      ? configuredRate * 0.8
      : scenario === "optimistic"
        ? Math.max(configuredRate, observedRate)
        : configuredRate,
    interestShare,
    processingFeeRate,
    disbursementRatio,
    growthRate: scenario === "conservative" ? Math.min(0, configuredGrowth) : scenario === "optimistic" ? Math.max(0, configuredGrowth) : configuredGrowth,
    reserveRate,
    cashFloor,
    rotationFloor,
  };

  const previewState = { cash: initialCash, rotation: initialRotation };
  let earliestSafeOffset: number | null = null;
  for (let index = 0; index < PLAN_MONTHS; index += 1) {
    const preview = operatingPreview(index, previewState, scenarioContext, Math.max(0, settings.startingWithdrawal));
    if (preview.safe) {
      earliestSafeOffset = index + 1;
      break;
    }
    const noWithdrawal = operatingPreview(index, previewState, scenarioContext, 0);
    previewState.cash = noWithdrawal.cash;
    previewState.rotation = noWithdrawal.rotation;
  }

  const plannedStartOffset = clamp(Math.round(settings.plannedStartOffset), 1, PLAN_MONTHS);
  const recommendedStartOffset = earliestSafeOffset === null
    ? null
    : Math.max(earliestSafeOffset, plannedStartOffset);
  let cash = initialCash;
  let rotation = initialRotation;
  let cumulativeWithdrawn = 0;
  let availableProfit = 0;
  let rampAmount = Math.max(0, settings.startingWithdrawal);
  let hasStartedWithdrawals = false;
  let trailingSurplus: number[] = [];
  const rows: WithdrawalPlanRow[] = [];

  for (let index = 0; index < PLAN_MONTHS; index += 1) {
    const start = new Date(now);
    start.setDate(1);
    start.setHours(0, 0, 0, 0);
    start.setMonth(start.getMonth() + index + 1);
    const label = makeMonthLabel(start.getTime());
    const shouldTryWithdrawal = recommendedStartOffset !== null
      ? index + 1 >= recommendedStartOffset
      : index + 1 >= plannedStartOffset;
    const desiredWithdrawal = shouldTryWithdrawal ? rampAmount : 0;
    const preview = operatingPreview(index, { cash, rotation }, scenarioContext, desiredWithdrawal);
    const withdrawal = desiredWithdrawal > 0 && preview.safe ? roundRupees(desiredWithdrawal) : 0;
    const final = withdrawal === desiredWithdrawal
      ? preview
      : operatingPreview(index, { cash, rotation }, scenarioContext, 0);
    availableProfit = Math.max(0, availableProfit + final.profit);
    const profitWithdrawal = Math.min(withdrawal, availableProfit);
    const principalWithdrawal = Math.max(0, withdrawal - profitWithdrawal);
    availableProfit = Math.max(0, availableProfit - profitWithdrawal);
    cumulativeWithdrawn += withdrawal;
    const rowStatus: WithdrawalPlanRow["status"] = !shouldTryWithdrawal
      ? "not-yet"
      : withdrawal > 0
        ? "safe"
        : "caution";
    let reason = "";
    if (!shouldTryWithdrawal) reason = "Before the planned start month.";
    else if (withdrawal === 0) {
      const failed = operatingPreview(index, { cash, rotation }, scenarioContext, desiredWithdrawal);
      reason = !failed.reserveAndBufferOk
        ? "Cash would fall below the minimum buffer and risk reserve."
        : !failed.rotationOk || !failed.capitalOk
          ? "Withdrawal would reduce the capital needed to keep lending active."
          : "No safe withdrawal is available this month.";
    }
    rows.push({
      monthStart: start.getTime(),
      label,
      projectedCollections: final.collections,
      projectedLending: final.lending,
      projectedProfit: final.profit,
      badDebtReserve: final.reserve,
      capitalInRotation: final.rotation,
      cashBuffer: Math.round(final.cash),
      recommendedWithdrawal: withdrawal,
      profitWithdrawal: roundRupees(profitWithdrawal),
      principalWithdrawal: roundRupees(principalWithdrawal),
      cumulativeWithdrawn: roundRupees(cumulativeWithdrawn),
      remainingCapital: Math.round(final.capital),
      status: rowStatus,
      reason,
    });
    cash = final.cash;
    rotation = final.rotation;
    trailingSurplus.push(final.profit);
    trailingSurplus = trailingSurplus.slice(-3);
    if (withdrawal > 0) hasStartedWithdrawals = true;
    const nextRamp = rampAmount + Math.max(0, settings.rampStep);
    const trailingThreeSurplus = trailingSurplus.reduce((sum, amount) => sum + Math.max(0, amount), 0);
    if (hasStartedWithdrawals && trailingSurplus.length === 3 && trailingThreeSurplus >= 1.5 * nextRamp) {
      rampAmount = nextRamp;
    }
  }

  return {
    ready: true,
    note: data.writeOffDataAvailable
      ? "Risk reserve uses recorded write-off data and overdue balances."
      : "No fraud or write-off fields are recorded. The reserve uses overdue exposure as a proxy, not a confirmed loss rate.",
    usableMonths,
    weightedMonthlyProfit3: Math.round(monthlyProfit3),
    weightedMonthlyProfit6: Math.round(monthlyProfit6),
    collectionEfficiencyPct: roundRupees(collectionEfficiencyPct),
    capitalAtRisk,
    earliestSafeOffset,
    recommendedStartOffset,
    firstYearWithdrawals: roundRupees(rows.slice(0, 12).reduce((sum, row) => sum + row.recommendedWithdrawal, 0)),
    rows,
  };
}
