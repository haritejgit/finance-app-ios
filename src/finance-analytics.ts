import AsyncStorage from "@react-native-async-storage/async-storage";
import { collection, doc, getDocs, onSnapshot, query, where, getDoc, type Unsubscribe } from "firebase/firestore";
import { db } from "./firebase";
import { Customer, Loan, Payment, Village } from "./types";
import { DAY_MS as DAY, endOfMonth, getLoanDistributedAmount, getLoanPrincipalAmount, getRenewalCashMovement, isCashCollectionPayment, money, startOfDay, startOfMonth, toMillis, weekStart } from "./business-logic";
import { getRecordedNetDisbursement } from "./processing-fee";
import { estimateExpectedCollections } from "./cash-flow-radar";
import { filterCustomersWithVillage } from "./utils";
import type { Investment, Expense, NestedExpense } from "./repository";
import type { InvestmentPlan } from "./investment-planning";
import { calculateWalletBalances } from "./wallet-balances";
import { reportAppError } from "./error-logging";
import { summarizeDueAlerts } from "./dashboard-summary";
import { calculateLoanOverdue } from "./overdue-calculation";
import { buildWithdrawalPlannerData, type WithdrawalPlannerData } from "./withdrawal-planner";

export type CustomerState = "paid" | "pending" | "overdue" | "closed";

export type MonthlyTrendPoint = {
  label: string;
  month: number; // 0-indexed month
  year: number;
  collected: number;
  distributed: number;
  invested: number;
  expenses: number;
};

export type ExpenseBreakdownItem = {
  description: string;
  amount: number;
  percentage: number;
};

export type PredictionItem = {
  label: string;         // e.g. "July 2026"
  collection: number;
  expenses: number;
  netCash: number;
  confidence: number;    // 0–100
};

export type DashboardAnalytics = {
  totals: {
    totalCollection: number;
    internalRolloverSettlements: number;
    monthlyRolloverSettlements: number;
    totalDistributed: number;
    pendingAmount: number;
    monthlyRevenue: number;
    previousMonthlyRevenue: number;
    customerCount: number;
    activeLoanCount: number;
    distributedThisMonth: number;
    distributedToday: number;
    collectionToday: number;
    dueMarksThisMonth: number;
    // NEW: investment/expense-aware fields
    totalInvestments: number;
    totalExpenses: number;
    monthlyInvestments: number;
    monthlyExpenses: number;
    previousMonthlyExpenses: number;
    netCashPosition: number;
    balancingFund: number;
    cashWalletBalance: number;
    phonePeWalletBalance: number;
    totalWalletFunds: number;
    repaidThisMonth: number;
    activeLentOut: number;
    outstandingDues: number;
  };
  weeklyTrend: {
    label: string;
    collection: number;
    distribution: number;
    dues: number;
    investments: number;
    expenses: number;
  }[];
  monthlyTrend: MonthlyTrendPoint[];
  dailyCashFlow: {
    label: string;
    date: number;
    inflow: number;
    outflow: number;
    net: number;
  }[];
  expenseBreakdown: ExpenseBreakdownItem[];
  customerHealth: {
    activeCustomers: number;
    overdueCustomers: number;
    onTimePaymentRate: number;
  };
  predictions: PredictionItem[];
  expectedCollectionTomorrow: number;
  cashFlowRadar: {
    weeklyScheduledCollections: number;
    expectedNext7Days: number;
    expectedNext30Days: number;
    expectedNext90Days: number;
    walletBalanceReliable: boolean;
    onTimePercent: number;
    minimumReserve: number;
    investmentPlans: InvestmentPlan[];
  };
  recentTransactions: {
    id: string;
    customerId?: string;
    customerName: string;
    villageName: string;
    amountPaid: number;
    paymentDate: number;
    paymentMode: string;
    paymentType: string;
  }[];
  dueAlerts: {
    customerId: string;
    customerName: string;
    phone: string;
    villageName: string;
    balanceAmount: number;
    weeklyAmount: number;
    dueAmount: number;
    dueCount: number;
    lastDueDate: number;
  }[];
  dueAlertSummary: { overdueAmount: number; customerCount: number; dueMarkCount: number };
  withdrawalPlannerData?: WithdrawalPlannerData;
  customerStates: Record<string, CustomerState>;
  insights: string[];
  aiInsights: string[];
  routeProgresses?: Record<string, { target: number; collected: number; dueAmount: number; customerCount: number; paidCustomerCount: number; dueCustomerCount: number }>;
};

// Version the cache shape so pre-summary snapshots cannot undercount overdue
// totals after the new full-collection summary is introduced.
const DASHBOARD_CACHE_PREFIX = "dashboardAnalytics:v3:";
const memoryAnalyticsCache: Record<string, DashboardAnalytics> = {};

type OwnerDashboardSnapshot = {
  complete: boolean;
  villages: Village[];
  customers: Customer[];
  loans: Loan[];
  payments: Payment[];
  investments: Investment[];
  expenses: Expense[];
  balancingFund: number;
  userProfile: any;
  privateFinanceSettings: any;
  investmentPlans: InvestmentPlan[];
};

export async function getCachedDashboardAnalytics(
  userId: string,
  nestedUserId?: string,
  selectedVillageId?: string
): Promise<DashboardAnalytics | null> {
  const cacheKey = `${DASHBOARD_CACHE_PREFIX}${userId}:${nestedUserId || ""}:${selectedVillageId || "ALL"}:${startOfDay(Date.now())}`;
  if (memoryAnalyticsCache[cacheKey]) {
    return memoryAnalyticsCache[cacheKey];
  }
  try {
    const raw = await AsyncStorage.getItem(cacheKey);
    if (raw) {
      const parsed = JSON.parse(raw) as DashboardAnalytics;
      memoryAnalyticsCache[cacheKey] = parsed;
      return parsed;
    }
  } catch {
    // Ignore cache read failures
  }
  return null;
}

function changeText(current: number, previous: number, label: string) {
  if (previous <= 0 && current > 0) return `${label} started this period with Rs.${Math.round(current).toLocaleString("en-IN")} collected.`;
  if (previous <= 0) return `${label} has no prior period baseline yet.`;
  const change = ((current - previous) / previous) * 100;
  const direction = change >= 0 ? "increased" : "decreased";
  return `${label} ${direction} ${Math.abs(change).toFixed(1)}% versus the previous month.`;
}

async function getUserCollection<T>(userId: string, name: string): Promise<T[]> {
  const snap = await getDocs(query(collection(db, name), where("userId", "==", userId)));
  return snap.docs.map((docSnap) => ({ ...(docSnap.data() as object), id: docSnap.id })) as T[];
}

function normalizeCustomerForAnalytics(customer: any): Customer {
  return {
    ...customer,
    id: customer.id,
    villageId: customer.villageId ?? customer.village_id ?? customer.village ?? "",
  } as Customer;
}

function normalizeLoanForAnalytics(loan: any): Loan {
  return {
    ...loan,
    id: loan.id,
    customerId: loan.customerId ?? loan.customer_id ?? "",
    startDate: toMillis(loan.startDate ?? loan.start_date ?? loan.date ?? loan.createdAt),
    principalAmount: getLoanPrincipalAmount(loan),
    balanceAmount: money(loan.balanceAmount ?? loan.balance_amount),
    totalPayable: money(loan.totalPayable ?? loan.total_payable),
  } as Loan;
}

function normalizePaymentForAnalytics(payment: any, customerIdByLoanId: Map<string, string>): Payment {
  const loanId = payment.loanId ?? payment.loan_id ?? "";
  return {
    ...payment,
    id: payment.id,
    loanId,
    customerId: payment.customerId ?? payment.customer_id ?? customerIdByLoanId.get(loanId),
    paymentDate: toMillis(payment.paymentDate ?? payment.date ?? payment.createdAt),
    amountPaid: money(payment.amountPaid ?? payment.amount_paid ?? payment.amount),
    paymentType: payment.paymentType ?? payment.payment_type ?? payment.type ?? "REGULAR",
    paymentMode: payment.paymentMode ?? payment.payment_mode ?? "CASH",
  } as Payment;
}

// Helper to get start/end of a specific month offset (0 = current, -1 = previous, etc.)
function getMonthRange(offset: number): { start: number; end: number; label: string; month: number; year: number } {
  const now = new Date();
  const targetDate = new Date(now.getFullYear(), now.getMonth() + offset, 1);
  const start = targetDate.getTime();
  const endDate = new Date(targetDate.getFullYear(), targetDate.getMonth() + 1, 0, 23, 59, 59, 999);
  const end = endDate.getTime();
  const label = targetDate.toLocaleDateString("en-US", { month: "short", year: "numeric" });
  return { start, end, label, month: targetDate.getMonth(), year: targetDate.getFullYear() };
}

export function getExpectedWeeklyCollectionAmount(loan: Loan): number {
  const principal = getLoanPrincipalAmount(loan as any);
  return Math.min(loan.balanceAmount, Math.max(1, Math.round(principal / 10)));
}

export async function getDashboardAnalytics(
  userId: string,
  nestedUserId?: string,
  selectedVillageId?: string,
  ownerSnapshot?: OwnerDashboardSnapshot
): Promise<DashboardAnalytics> {
  // For nested users, never use cache — their collectionToday changes frequently
  const cacheKey = `${DASHBOARD_CACHE_PREFIX}${userId}:${nestedUserId || ""}:${selectedVillageId || "ALL"}:${startOfDay(Date.now())}`;
  let cached: DashboardAnalytics | null = null;
  if (!nestedUserId) {
    try {
      const cachedValue = await AsyncStorage.getItem(cacheKey);
      cached = cachedValue ? (JSON.parse(cachedValue) as DashboardAnalytics) : null;
    } catch {
      cached = null;
    }
  }

  let villages: Village[] = [];
  let customersRaw: Customer[] = [];
  let loansRaw: Loan[] = [];
  let paymentsRaw: Payment[] = [];
  let investmentsRaw: Investment[] = [];
  let expensesRaw: Expense[] = [];
  let bfAmount = 0;
  let userProfile: any = {};
  let privateFinanceSettings: any = {};
  let privateInvestmentPlans: InvestmentPlan[] = [];
  let nestedTxns: any[] = [];
  let nestedCusts: any[] = [];

  try {
    if (nestedUserId) {
      // For nested user, skip restricted owner collections to prevent Permission Denied errors
      const [vSnap, cSnap, lSnap, pSnap, userSnap] = await Promise.all([
        getUserCollection<Village>(userId, "villages"),
        getUserCollection<Customer>(userId, "customers"),
        getUserCollection<Loan>(userId, "loans"),
        getUserCollection<Payment>(userId, "payments"),
        getDoc(doc(db, "users", userId)),
      ]);
      villages = vSnap;
      customersRaw = cSnap;
      loansRaw = lSnap;
      paymentsRaw = pSnap;
      userProfile = userSnap.exists() ? userSnap.data() : {};
    } else if (ownerSnapshot?.complete) {
      // The owner subscriptions already read these exact documents. Reuse that
      // snapshot instead of issuing a second full set of collection reads.
      villages = ownerSnapshot.villages;
      customersRaw = ownerSnapshot.customers;
      loansRaw = ownerSnapshot.loans;
      paymentsRaw = ownerSnapshot.payments;
      investmentsRaw = ownerSnapshot.investments;
      expensesRaw = ownerSnapshot.expenses;
      bfAmount = ownerSnapshot.balancingFund;
      userProfile = ownerSnapshot.userProfile;
      privateFinanceSettings = ownerSnapshot.privateFinanceSettings;
      privateInvestmentPlans = ownerSnapshot.investmentPlans;
    } else {
      // Owner user gets standard complete load
      const [vSnap, cSnap, lSnap, pSnap, iSnap, eSnap, bfSnap, userSnap, privateFinanceSnap, privatePlansSnap] = await Promise.all([
        getUserCollection<Village>(userId, "villages"),
        getUserCollection<Customer>(userId, "customers"),
        getUserCollection<Loan>(userId, "loans"),
        getUserCollection<Payment>(userId, "payments"),
        getUserCollection<Investment>(userId, "investments"),
        getUserCollection<Expense>(userId, "expenses"),
        getDoc(doc(db, "balancingFund", userId)),
        getDoc(doc(db, "users", userId)),
        getDoc(doc(db, "users", userId, "privateFinance", "settings")),
        getDocs(collection(db, "users", userId, "investmentPlans")),
      ]);
      villages = vSnap;
      customersRaw = cSnap;
      loansRaw = lSnap;
      paymentsRaw = pSnap;
      investmentsRaw = iSnap;
      expensesRaw = eSnap;
      if (bfSnap.exists()) {
        bfAmount = money(bfSnap.data().amount);
      }
      userProfile = userSnap.exists() ? userSnap.data() : {};
      privateFinanceSettings = privateFinanceSnap.exists() ? privateFinanceSnap.data() : {};
      privateInvestmentPlans = privatePlansSnap.docs.map((plan) => plan.data() as InvestmentPlan);
    }
  } catch (error: any) {
    reportAppError(error, "dashboard-data-load");

    if (cached) return cached;
    throw error;
  }

  // Fetch nested data separately so errors here don't fall back to stale cache
  let nestedBfAmount = 0;
  let nestedExpenses: NestedExpense[] = [];
  if (nestedUserId) {
    const todayDateStr = new Date().toISOString().split("T")[0]; // YYYY-MM-DD
    const nestedBfDocId = `${userId}_nested_${nestedUserId}_${todayDateStr}`;

    try {
      const ntSnap = await getDocs(query(collection(db, "nestedTransactions"), where("nestedUid", "==", nestedUserId)));
      nestedTxns = ntSnap.docs.map(doc => ({ id: doc.id, ...doc.data() as any, amount: money(doc.data().amount) }));
    } catch (err: any) {
      reportAppError(err, "dashboard-nested-transactions-load");
    }

    try {
      const ncSnap = await getDocs(query(collection(db, "nestedCustomers"), where("nestedUserId", "==", nestedUserId)));
      nestedCusts = ncSnap.docs.map(doc => ({ id: doc.id, ...doc.data() as any, isTemp: true }));
    } catch (err: any) {
      reportAppError(err, "dashboard-nested-customers-load");
    }

    try {
      const nestedBfSnap = await getDoc(doc(db, "balancingFund", nestedBfDocId));
      if (nestedBfSnap.exists()) {
      nestedBfAmount = money(nestedBfSnap.data().amount);
      } else {
        const nestedAccSnap = await getDoc(doc(db, "nestedAccounts", nestedUserId));
        if (nestedAccSnap.exists()) {
          nestedBfAmount = money(nestedAccSnap.data().balancingFund);
        }
      }
    } catch (err: any) {
      reportAppError(err, "dashboard-nested-balance-load");
    }

    try {
      const nestedExpSnap = await getDocs(query(collection(db, "nestedExpenses"), where("nestedUid", "==", nestedUserId)));
      nestedExpenses = nestedExpSnap.docs.map((docSnap) => ({
        ...docSnap.data() as NestedExpense,
        amount: money(docSnap.data().amount),
      }));
    } catch (err: any) {
      reportAppError(err, "dashboard-nested-expenses-load");
    }
  }

  // Normalize before applying an optional village filter so legacy village_id
  // records remain visible in both the all-village and per-village views.
  customersRaw = customersRaw.map(normalizeCustomerForAnalytics);

  if (selectedVillageId && selectedVillageId !== "ALL") {
    customersRaw = customersRaw.filter((c) => c.villageId === selectedVillageId);
    nestedCusts = nestedCusts.filter((c) => c.villageId === selectedVillageId);
    const allowedCustIds = new Set([
      ...customersRaw.map((c) => c.id),
      ...nestedCusts.map((c) => c.id)
    ]);
    nestedTxns = nestedTxns.filter((t) => t.customerId && allowedCustIds.has(t.customerId));
    investmentsRaw = [];
    expensesRaw = [];
    bfAmount = 0;
    nestedBfAmount = 0;
    nestedExpenses = [];
  }

  if (nestedUserId && nestedCusts.length > 0) {
    const nestedCustsFormatted = nestedCusts.map(c => ({
      ...c,
      userId: c.masterUserId,
    }));
    customersRaw = [...customersRaw, ...nestedCustsFormatted];
    
    nestedCustsFormatted.forEach(c => {
      const principal = money(c.principal) || 10000;
      const interest = principal * 0.2;
      const totalPayable = principal + interest;
      loansRaw.push({
        id: `temp_loan_${c.id}`,
        customerId: c.id,
        principalAmount: principal,
        interestAmount: interest,
        totalPayable,
        balanceAmount: totalPayable,
        userId: userId,
        startDate: c.createdAt,
        status: "ACTIVE",
        disbursement_mode: c.disbursementMode || "CASH",
        isTemp: true,
      } as any);
    });
  }

  if (nestedUserId && nestedTxns.length > 0) {
    const mappedNestedPayments = nestedTxns.map((nt) => {
      const ntNotes = nt.notes || "";
      const ntType = nt.type || "payment";
      let pType: "REGULAR" | "DUE" | "RENEWAL_CLOSURE" | "RENEWAL_DISBURSEMENT" = "REGULAR";
      if (ntType === "RENEWAL_CLOSURE") pType = "RENEWAL_CLOSURE";
      else if (ntType === "RENEWAL_DISBURSEMENT") pType = "RENEWAL_DISBURSEMENT";
      else if (ntType === "DUE") pType = "DUE";
      // "payment", "CASH", "PHONE" all map to REGULAR

      const isPhone = ntType === "PHONE" || ntNotes.toUpperCase().includes("PHONE");

      return {
        id: nt.id,
        loanId: nt.loanId || "",
        customerId: nt.customerId,
        amountPaid: nt.amount,
        paymentDate: nt.date,
        paymentMode: isPhone ? "PHONE" as const : "CASH" as const,
        paymentType: pType,
        type: pType === "DUE" ? "DUE" : (isPhone ? "PHONE" : "CASH"),
        notes: ntNotes,
        userId: userId,
      } as any;
    });
    paymentsRaw = [...paymentsRaw, ...mappedNestedPayments];
  }

  const villageById = new Map(villages.map((village) => [village.id, village]));
  const allCustomers = filterCustomersWithVillage(customersRaw.map(normalizeCustomerForAnalytics))
    .filter((customer) => villageById.has(customer.villageId));
  const allCustomersById = new Map(allCustomers.map((customer) => [customer.id, customer]));

  const customers = allCustomers.filter((customer) => customer.isActive !== false);
  const customerById = new Map(customers.map((customer) => [customer.id, customer]));
  // NOTE: UI-only filter. Customer documents in Firestore are NOT modified.
  const namedListCustomerIds = new Set(customers.map((customer) => customer.id));
  const loansNormalized = loansRaw.map((rawLoan) => {
    const loan = normalizeLoanForAnalytics(rawLoan);
    return {
      ...loan,
      distributedAmount: getLoanDistributedAmount(loan as any),
    };
  });
  const seenLoanKeys = new Set<string>();
  const loans = loansNormalized.filter((loan) => {
    const key = `${loan.customerId}:${loan.startDate}:${loan.principalAmount}:${loan.status}`;
    if (seenLoanKeys.has(key)) return false;
    seenLoanKeys.add(key);
    return true;
  });
  const activeLoans = loans.filter((loan) => loan.status === "ACTIVE" && customerById.has(loan.customerId));
  const activeLoanByCustomerId = new Map(activeLoans.map((loan) => [loan.customerId, loan]));
  const customerIdByLoanId = new Map(loans.map((loan) => [loan.id, loan.customerId]));
  const payments = paymentsRaw
    .map((payment) => normalizePaymentForAnalytics(payment, customerIdByLoanId))
    .filter((payment) => !!payment.customerId && allCustomersById.has(payment.customerId));

  const todayStart = startOfDay(Date.now());
  const todayEnd = todayStart + DAY - 1;
  const monthStart = startOfMonth();
  const monthEnd = endOfMonth();
  const previousMonthStart = startOfMonth(-1);
  const paymentsByCustomerAndLoan = new Map<string, Map<string, Payment[]>>();
  payments.forEach((payment) => {
    const customerId = payment.customerId;
    if (!customerId) return;
    const customerPaymentsByLoan = paymentsByCustomerAndLoan.get(customerId) ?? new Map<string, Payment[]>();
    const loanPayments = customerPaymentsByLoan.get(payment.loanId) ?? [];
    loanPayments.push(payment);
    customerPaymentsByLoan.set(payment.loanId, loanPayments);
    paymentsByCustomerAndLoan.set(customerId, customerPaymentsByLoan);
  });
  const previousMonthEnd = endOfMonth(-1);

  // A renewal closure is a settlement, not a cash receipt by itself. Net the
  // settlement against new lending and report only the external cash movement.
  const cashCollections = payments.filter(isCashCollectionPayment);
  const internalRolloverSettlements = payments
    .filter((payment) => payment.paymentType === "RENEWAL_CLOSURE" || (payment as any).type === "RENEWAL_CLOSURE")
    .reduce((sum, payment) => sum + money(payment.amountPaid), 0);
  const cashMovementForPeriod = (start: number, end: number) => {
    const grossDisbursed = loans
      .filter((loan) => loan.startDate >= start && loan.startDate <= end && allCustomersById.has(loan.customerId))
      .reduce((sum, loan) => sum + loan.distributedAmount, 0);
    const rolloverOffset = payments
      .filter((payment) => (payment.paymentType === "RENEWAL_CLOSURE" || (payment as any).type === "RENEWAL_CLOSURE")
        && payment.paymentDate >= start && payment.paymentDate <= end)
      .reduce((sum, payment) => sum + money(payment.amountPaid), 0);
    const renewalMovement = getRenewalCashMovement(grossDisbursed, rolloverOffset);
    return {
      collected: cashCollections
        .filter((payment) => payment.paymentDate >= start && payment.paymentDate <= end)
        .reduce((sum, payment) => sum + money(payment.amountPaid), 0) + renewalMovement.collected,
      distributed: renewalMovement.distributed,
    };
  };
  const lifetimeCashMovement = cashMovementForPeriod(0, Number.MAX_SAFE_INTEGER);
  const totalCollection = lifetimeCashMovement.collected;
  const totalDistributed = lifetimeCashMovement.distributed;
  const monthlyRolloverSettlements = payments
    .filter((payment) => (payment.paymentType === "RENEWAL_CLOSURE" || (payment as any).type === "RENEWAL_CLOSURE")
      && payment.paymentDate >= monthStart && payment.paymentDate <= monthEnd)
    .reduce((sum, payment) => sum + money(payment.amountPaid), 0);
  const monthlyCashMovement = cashMovementForPeriod(monthStart, monthEnd);
  const previousMonthlyCashMovement = cashMovementForPeriod(previousMonthStart, previousMonthEnd);
  const todayCashMovement = cashMovementForPeriod(todayStart, todayEnd);
  const monthlyRevenue = monthlyCashMovement.collected;
  const previousMonthlyRevenue = previousMonthlyCashMovement.collected;
  const collectionToday = todayCashMovement.collected;
  const pendingAmount = activeLoans.reduce((sum, loan) => sum + loan.balanceAmount, 0);
  const distributedThisMonth = monthlyCashMovement.distributed;
  const distributedToday = todayCashMovement.distributed;

  // Investment & Expense calculations
  const totalInvestments = investmentsRaw.reduce((sum, inv) => sum + money(inv.amount), 0);
  const totalExpenses = expensesRaw.reduce((sum, exp) => sum + money(exp.amount), 0);
  const monthlyInvestments = investmentsRaw
    .filter((inv) => inv.date >= monthStart && inv.date <= monthEnd)
    .reduce((sum, inv) => sum + money(inv.amount), 0);
  const monthlyExpenses = expensesRaw
    .filter((exp) => exp.date >= monthStart && exp.date <= monthEnd)
    .reduce((sum, exp) => sum + money(exp.amount), 0);
  const previousMonthlyExpenses = expensesRaw
    .filter((exp) => exp.date >= previousMonthStart && exp.date <= previousMonthEnd)
    .reduce((sum, exp) => sum + money(exp.amount), 0);

  // Net cash position: BF + investments + actual receipts - external advances - expenses.
  const netCashPosition = bfAmount + totalInvestments + totalCollection - totalDistributed - totalExpenses;
  const walletBalances = calculateWalletBalances(userProfile, loans as any[], payments as any[], expensesRaw, investmentsRaw);
  const cashWalletBalance = walletBalances.cash.current;
  const phonePeWalletBalance = walletBalances.phonePe.current;

  // Weekly trend (8 weeks) — now with investments and expenses
  const currentWeekStart = weekStart(Date.now());
  const weeklyTrend = Array.from({ length: 8 }, (_, index) => {
    const start = currentWeekStart - (7 - index) * 7 * DAY;
    const end = start + 7 * DAY - 1;
    const label = new Date(start).toLocaleDateString("en-US", { month: "short", day: "numeric" });
    const cashMovement = cashMovementForPeriod(start, end);
    return {
      label,
      collection: cashMovement.collected,
      distribution: cashMovement.distributed,
      dues: payments.filter((payment) => (payment.paymentType === "DUE" || (payment as any).type === "DUE") && payment.paymentDate >= start && payment.paymentDate <= end).length,
      investments: investmentsRaw
        .filter((inv) => inv.date >= start && inv.date <= end)
        .reduce((sum, inv) => sum + money(inv.amount), 0),
      expenses: expensesRaw
        .filter((exp) => exp.date >= start && exp.date <= end)
        .reduce((sum, exp) => sum + money(exp.amount), 0),
    };
  });

  // Monthly trend (last 6 months)
  const monthlyTrend: MonthlyTrendPoint[] = Array.from({ length: 6 }, (_, index) => {
    const { start, end, label, month, year } = getMonthRange(index - 5); // -5 to 0 = 6 months back to current
    const cashMovement = cashMovementForPeriod(start, end);
    return {
      label,
      month,
      year,
      collected: cashMovement.collected,
      distributed: cashMovement.distributed,
      invested: investmentsRaw
        .filter((inv) => inv.date >= start && inv.date <= end)
        .reduce((sum, inv) => sum + money(inv.amount), 0),
      expenses: expensesRaw
        .filter((exp) => exp.date >= start && exp.date <= end)
        .reduce((sum, exp) => sum + money(exp.amount), 0),
    };
  });

  const dailyCashFlow = Array.from({ length: 30 }, (_, index) => {
    const start = todayStart - (29 - index) * DAY;
    const end = start + DAY - 1;
    const cashMovement = cashMovementForPeriod(start, end);
    const inflow = cashMovement.collected;
    const outflow = cashMovement.distributed +
      expensesRaw
        .filter((expense) => expense.date >= start && expense.date <= end)
        .reduce((sum, expense) => sum + money(expense.amount), 0);
    return {
      label: new Date(start).toLocaleDateString("en-IN", { day: "2-digit", month: "short" }),
      date: start,
      inflow,
      outflow,
      net: inflow - outflow,
    };
  });

  // Expense breakdown by description/category, merged case-insensitively.
  const expenseMap = new Map<string, { description: string; amount: number }>();
  expensesRaw.forEach((exp) => {
    const desc = (exp.description || "Other").trim();
    const key = desc.toLocaleLowerCase("en-IN");
    const existing = expenseMap.get(key);
    expenseMap.set(key, {
      description: existing?.description ?? desc,
      amount: (existing?.amount ?? 0) + money(exp.amount),
    });
  });
  const expenseBreakdown: ExpenseBreakdownItem[] = Array.from(expenseMap.values())
    .map(({ description, amount }) => ({
      description,
      amount,
      percentage: totalExpenses > 0 ? (amount / totalExpenses) * 100 : 0,
    }))
    .sort((a, b) => b.amount - a.amount)
    .slice(0, 8);

  // 3-month predictions
  // Use last 3 months of data for averages
  const last3Months = monthlyTrend.slice(-3);
  const avgCollection = last3Months.length > 0
    ? last3Months.reduce((s, m) => s + m.collected, 0) / last3Months.length : 0;
  const avgDistributed = last3Months.length > 0
    ? last3Months.reduce((s, m) => s + m.distributed, 0) / last3Months.length : 0;
  const avgExpenses = last3Months.length > 0
    ? last3Months.reduce((s, m) => s + m.expenses, 0) / last3Months.length : 0;
  const avgInvested = last3Months.length > 0
    ? last3Months.reduce((s, m) => s + m.invested, 0) / last3Months.length : 0;

  // Calculate consistency (coefficient of variation) for confidence
  const collectionValues = last3Months.map((m) => m.collected);
  const collMean = avgCollection;
  const collStdDev = collectionValues.length > 1
    ? Math.sqrt(collectionValues.reduce((s, v) => s + Math.pow(v - collMean, 2), 0) / collectionValues.length)
    : 0;
  const collectionCV = collMean > 0 ? (collStdDev / collMean) : 1;
  const baseConfidence = Math.max(20, Math.min(95, Math.round(100 - collectionCV * 100)));

  const predictions: PredictionItem[] = Array.from({ length: 3 }, (_, index) => {
    const { label } = getMonthRange(index + 1); // next 3 months
    const decay = 1 - (index * 0.05); // slightly reduce confidence further out
    const projectedCollection = avgCollection * decay;
    const projectedExpenses = avgExpenses;
    const projectedNet = netCashPosition + (index + 1) * (avgCollection + avgInvested - avgDistributed - avgExpenses);
    return {
      label,
      collection: Math.round(projectedCollection),
      expenses: Math.round(projectedExpenses),
      netCash: Math.round(projectedNet),
      confidence: Math.max(15, Math.round(baseConfidence * decay)),
    };
  });
  // Calculate Tomorrow's Expected Collection from tomorrow's route target, not collected payments.
  const tomorrowObj = new Date();
  tomorrowObj.setDate(tomorrowObj.getDate() + 1);
  const tomorrowDayLong = tomorrowObj.toLocaleDateString("en-US", { weekday: "long" }).toLowerCase();
  const tomorrowDayShort = tomorrowObj.toLocaleDateString("en-US", { weekday: "short" }).toLowerCase();

  const isTomorrowVillage = (v: any) => {
    if (!v?.dayOfWeek) return false;
    const dayStr = String(v.dayOfWeek).trim().toLowerCase();
    return dayStr.includes(tomorrowDayLong) || tomorrowDayLong.includes(dayStr) || dayStr.startsWith(tomorrowDayShort);
  };

  const tomorrowVillageIds = new Set(
    villages.filter(isTomorrowVillage).map((v) => v.id)
  );

  let expectedCollectionTomorrow = 0;

  const recentTransactions = cashCollections
    .sort((a, b) => b.paymentDate - a.paymentDate)
    .map((payment) => {
      const customer = payment.customerId ? allCustomersById.get(payment.customerId) : undefined;
      if (!customer) return null;
      const village = customer ? villageById.get(customer.villageId) : undefined;
      return {
        id: payment.id,
        customerId: payment.customerId,
        customerName: customer?.name ?? "Unknown customer",
        villageName: village?.name ?? "No village",
        amountPaid: payment.amountPaid,
        paymentDate: payment.paymentDate,
        paymentMode: payment.paymentMode,
        paymentType: payment.paymentType,
      };
    })
    .filter((item): item is NonNullable<typeof item> => item !== null)
    .slice(0, 8);

  const now = Date.now();
  // Pre-calculate dues for all active loans
  const dueInfoByCustomerId = new Map<string, { dueCount: number; lastDueDate: number }>();
  activeLoans.forEach((loan) => {
    const customer = customerById.get(loan.customerId);
    if (!customer || !namedListCustomerIds.has(customer.id)) return;

    // Payments for this customer and this loan. Extra installments clear the
    // oldest missed weeks before a reminder is calculated.
    const customerPayments = paymentsByCustomerAndLoan.get(customer.id)?.get(loan.id) ?? [];
    const overdue = calculateLoanOverdue(loan as any, customerPayments as any[], now);
    if (overdue.dueCount > 0) {
      dueInfoByCustomerId.set(customer.id, { dueCount: overdue.dueCount, lastDueDate: overdue.lastDueDate });
    }
  });

  const allDueAlerts = Array.from(dueInfoByCustomerId.entries())
    .map(([customerId, { dueCount, lastDueDate }]) => {
      const customer = customerById.get(customerId)!;
      const village = villageById.get(customer.villageId);
      const loan = activeLoanByCustomerId.get(customerId)!;
      const weeklyAmount = getExpectedWeeklyCollectionAmount(loan);
      const dueAmount = Math.min(loan.balanceAmount, weeklyAmount * dueCount);
      return {
        customerId,
        customerName: customer.name,
        phone: customer.phone,
        villageName: village?.name ?? "No village",
        balanceAmount: loan.balanceAmount,
        weeklyAmount,
        dueAmount,
        dueCount,
        lastDueDate,
      };
    })
    .sort((a, b) => {
      if (b.dueCount !== a.dueCount) {
        return b.dueCount - a.dueCount;
      }
      return b.lastDueDate - a.lastDueDate;
    });
  const dueAlertSummary = summarizeDueAlerts(allDueAlerts);
  const dueAlerts = allDueAlerts.slice(0, 80);
  const withdrawalPlannerData = !nestedUserId && (!selectedVillageId || selectedVillageId === "ALL")
    ? buildWithdrawalPlannerData({
        loans: loans as any,
        payments: payments as any,
        customers: allCustomers as any,
        expenses: expensesRaw as any,
        investments: investmentsRaw as any,
        walletOpeningDate: userProfile.walletOpeningDate,
        cashOpeningBalance: money(userProfile.cashOpeningBalance),
        phonePeOpeningBalance: money(userProfile.phonePeOpeningBalance),
        currentCash: cashWalletBalance + phonePeWalletBalance,
        overdueExposure: dueAlertSummary.overdueAmount,
        walletReliable: !!userProfile.walletOpeningDate,
      })
    : undefined;

  const customerStates: Record<string, CustomerState> = Object.fromEntries(
    customers.map((customer) => {
      const loan = activeLoanByCustomerId.get(customer.id);
      const dueInfo = dueInfoByCustomerId.get(customer.id);
      const dueCount = dueInfo?.dueCount ?? 0;
      const lastDueDate = dueInfo?.lastDueDate ?? 0;
      const hasRecentDue = dueCount > 0 && lastDueDate >= now - 30 * DAY;
      const state: CustomerState = !loan || loan.balanceAmount <= 0 ? "closed" : hasRecentDue ? "overdue" : "pending";
      return [customer.id, state];
    })
  );
  recentTransactions.forEach((payment) => {
    if (payment.customerId && customerStates[payment.customerId] === "pending" && payment.paymentDate >= todayStart) {
      customerStates[payment.customerId] = "paid";
    }
  });
  const overdueCustomers = Object.values(customerStates).filter((state) => state === "overdue").length;
  const openCustomers = Object.values(customerStates).filter((state) => state === "paid" || state === "pending" || state === "overdue").length;
  const onTimeCustomers = Object.values(customerStates).filter((state) => state === "paid" || state === "pending").length;
  const onTimePaymentRate = openCustomers > 0 ? Math.round((onTimeCustomers / openCustomers) * 100) : 100;
  const weeklyScheduledCollections = activeLoans.reduce((sum, loan) => sum + (loan.startDate < startOfDay(Date.now()) ? getExpectedWeeklyCollectionAmount(loan) : 0), 0);
  const cashFlowRadar = {
    weeklyScheduledCollections,
    expectedNext7Days: estimateExpectedCollections(weeklyScheduledCollections, pendingAmount, onTimePaymentRate, 7),
    expectedNext30Days: estimateExpectedCollections(weeklyScheduledCollections, pendingAmount, onTimePaymentRate, 30),
    expectedNext90Days: estimateExpectedCollections(weeklyScheduledCollections, pendingAmount, onTimePaymentRate, 90),
    walletBalanceReliable: !!userProfile.walletOpeningDate,
    onTimePercent: onTimePaymentRate,
    minimumReserve: Math.max(0, money(privateFinanceSettings.minimumCashReserve)),
    investmentPlans: privateInvestmentPlans,
  };

  const dueMarksThisMonth = payments.filter(
    (payment) => (payment.paymentType === "DUE" || (payment as any).type === "DUE") && payment.paymentDate >= monthStart && payment.paymentDate <= monthEnd
  ).length;
  const currentWeekCollection = weeklyTrend[weeklyTrend.length - 1]?.collection ?? 0;
  const previousWeekCollection = weeklyTrend[weeklyTrend.length - 2]?.collection ?? 0;
  const collectionRatio = distributedThisMonth > 0 ? monthlyRevenue / distributedThisMonth : 0;
  const expenseRatio = monthlyRevenue > 0 ? (monthlyExpenses / monthlyRevenue) * 100 : 0;

  // Cash runway: months of operation at current expense rate with no new income
  const cashRunway = avgExpenses > 0 ? Math.round(netCashPosition / avgExpenses) : 999;

  const insights = [
    changeText(monthlyRevenue, previousMonthlyRevenue, "Collections"),
    dueMarksThisMonth > 0
      ? `${dueMarksThisMonth} due mark${dueMarksThisMonth === 1 ? "" : "s"} recorded this month. Prioritize high-balance follow-ups first.`
      : "No due marks this month. Collection discipline is holding steady.",
    collectionRatio > 1
      ? "Collections are ahead of this month's fresh distribution, improving cash position."
      : `Monthly recovery is at ${Math.round(collectionRatio * 100)}% of fresh distribution.`,
    // NEW expense/investment insights
    monthlyExpenses > 0
      ? `Expenses consume ${expenseRatio.toFixed(1)}% of this month's collections (Rs.${Math.round(monthlyExpenses).toLocaleString("en-IN")}).`
      : "No expenses recorded this month — great cost discipline!",
    monthlyInvestments > 0
      ? `Rs.${Math.round(monthlyInvestments).toLocaleString("en-IN")} invested this month, growing the capital base.`
      : "No new investments this month.",
  ];

  const aiInsights = [
    currentWeekCollection >= previousWeekCollection
      ? "AI insight: this week's route performance is improving; keep the same collection order and repeat the strongest shift."
      : "AI insight: this week is softer than last week; review overdue customers before approving renewals.",
    dueAlerts.length > 0
      ? `AI insight: ${dueAlerts[0].customerName} is the highest-priority reminder based on recency and outstanding balance.`
      : "AI insight: no urgent overdue pattern is visible in current active loans.",
    // NEW: cash position prediction
    cashRunway < 999
      ? `AI prediction: at current expense rate, cash runway is approximately ${cashRunway} month${cashRunway === 1 ? "" : "s"} without new income.`
      : "AI prediction: no significant recurring expenses detected; cash position is stable.",
    netCashPosition > 0
      ? `Net cash position is positive at Rs.${Math.round(netCashPosition).toLocaleString("en-IN")}. Business is solvent.`
      : `Warning: net cash position is negative (Rs.${Math.round(Math.abs(netCashPosition)).toLocaleString("en-IN")}). Consider reducing fresh distribution or increasing collections.`,
  ];

  // Group villages by day and shift
  const villagesByRoute = new Map<string, Village[]>();
  villages.forEach((v) => {
    const key = `${v.dayOfWeek}:${v.shift}`;
    const list = villagesByRoute.get(key) ?? [];
    list.push(v);
    villagesByRoute.set(key, list);
  });

  const routes = ["Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday", "Sunday"];
  const shiftsList = ["Morning", "Evening"];
  const routeProgresses: Record<string, { target: number; collected: number; dueAmount: number; customerCount: number; paidCustomerCount: number; dueCustomerCount: number }> = {};
  
  const weekStartVal = weekStart(Date.now());
  const weekPayments = cashCollections.filter(p => p.paymentDate >= weekStartVal);
  const weekPaidCustomerIds = new Set(weekPayments.map(p => p.customerId));
  const weekCollectionByCustomerId = new Map<string, number>();
  weekPayments.forEach((payment) => {
    if (!payment.customerId) return;
    weekCollectionByCustomerId.set(
      payment.customerId,
      (weekCollectionByCustomerId.get(payment.customerId) ?? 0) + money(payment.amountPaid)
    );
  });
  const weekDues = payments.filter(p => p.paymentDate >= weekStartVal && (p.paymentType === "DUE" || p.type === "DUE") && money(p.amountPaid) === 0);
  const weekDueCustomerIds = new Set(weekDues.map(p => p.customerId));

  routes.forEach((day) => {
    shiftsList.forEach((shift) => {
      const key = `${day}:${shift}`;
      const routeVillages = villagesByRoute.get(key) ?? [];
      const routeVillageIds = new Set(routeVillages.map(v => v.id));
      
      let target = 0;
      let collected = 0;
      let dueAmount = 0;
      let customerCount = 0;
      let paidCustomerCount = 0;
      let dueCustomerCount = 0;

      customers.forEach((c) => {
        if (routeVillageIds.has(c.villageId)) {
          const loan = activeLoanByCustomerId.get(c.id);
          if (loan && loan.balanceAmount > 0 && loan.startDate < weekStartVal) {
            customerCount++;
            const weeklyAmount = getExpectedWeeklyCollectionAmount(loan);
            target += weeklyAmount;

            if (weekPaidCustomerIds.has(c.id)) {
              paidCustomerCount++;
              collected += weekCollectionByCustomerId.get(c.id) ?? 0;
            } else if (weekDueCustomerIds.has(c.id)) {
              dueCustomerCount++;
              dueAmount += weeklyAmount;
            }
          }
        }
      });

      routeProgresses[key] = {
        target,
        collected,
        dueAmount,
        customerCount,
        paidCustomerCount,
        dueCustomerCount,
      };
    });
  });

  if (tomorrowVillageIds.size > 0) {
    customers.forEach((c) => {
      if (!tomorrowVillageIds.has(c.villageId)) return;
      const loan = activeLoanByCustomerId.get(c.id);
      if (loan && loan.balanceAmount > 0 && loan.startDate < weekStartVal) {
        expectedCollectionTomorrow += getExpectedWeeklyCollectionAmount(loan);
      }
    });
  } else {
    const totalWeeklyExpected = activeLoans.reduce((sum, loan) => {
      if (loan.startDate >= weekStartVal) return sum;
      return sum + getExpectedWeeklyCollectionAmount(loan);
    }, 0);
    expectedCollectionTomorrow = Math.round(totalWeeklyExpected / 6);
  }

  const dashboardAnalytics: DashboardAnalytics = {
    totals: {
      totalCollection,
      internalRolloverSettlements,
      monthlyRolloverSettlements,
      totalDistributed,
      pendingAmount,
      monthlyRevenue,
      previousMonthlyRevenue,
      customerCount: customers.length,
      activeLoanCount: activeLoans.length,
      distributedThisMonth,
      distributedToday,
      collectionToday,
      dueMarksThisMonth,
      totalInvestments,
      totalExpenses,
      monthlyInvestments,
      monthlyExpenses,
      previousMonthlyExpenses,
      netCashPosition,
      balancingFund: bfAmount,
      cashWalletBalance,
      phonePeWalletBalance,
      totalWalletFunds: cashWalletBalance + phonePeWalletBalance,
      repaidThisMonth: money(monthlyRevenue),
      activeLentOut: pendingAmount,
      outstandingDues: dueAlerts.reduce((sum, alert) => sum + alert.dueAmount, 0),
    },
    weeklyTrend,
    monthlyTrend,
    dailyCashFlow,
    expenseBreakdown,
    customerHealth: {
      activeCustomers: customers.length,
      overdueCustomers,
      onTimePaymentRate,
    },
    predictions,
    expectedCollectionTomorrow,
    cashFlowRadar,
    recentTransactions,
    dueAlerts,
    dueAlertSummary,
    withdrawalPlannerData,
    customerStates,
    insights,
    aiInsights,
    routeProgresses,
  };

  if (nestedUserId) {
    // Loan closures settle an old balance during renewal but do not add cash.
    const nestedRegularTxns = nestedTxns.filter(t => t.type === "payment" || t.type === "regular" || t.type === "CASH" || t.type === "PHONE" || t.type === "RENEWAL_CLOSURE");
    const nestedCashTxns = nestedRegularTxns.filter(t => t.type !== "RENEWAL_CLOSURE");
    const nestedRolloverSettlements = nestedRegularTxns
      .filter(t => t.type === "RENEWAL_CLOSURE")
      .reduce((sum, t) => sum + money(t.amount), 0);
    const rawTotalColl = nestedCashTxns.reduce((sum, t) => sum + money(t.amount), 0);
    const monthlyRolloverSettlements = nestedRegularTxns
      .filter(t => t.type === "RENEWAL_CLOSURE" && t.date >= monthStart && t.date <= monthEnd)
      .reduce((sum, t) => sum + money(t.amount), 0);
    const todayRolloverSettlements = nestedRegularTxns
      .filter(t => t.type === "RENEWAL_CLOSURE" && t.date >= todayStart && t.date <= todayEnd)
      .reduce((sum, t) => sum + money(t.amount), 0);

    const rawMonthlyRev = nestedCashTxns
      .filter(t => t.date >= monthStart && t.date <= monthEnd)
      .reduce((sum, t) => sum + money(t.amount), 0);
      
    const rawCollToday = nestedCashTxns
      .filter(t => t.date >= todayStart && t.date <= todayEnd)
      .reduce((sum, t) => sum + money(t.amount), 0);

    // 2. Calculate disbursements (nestedCustomers registrations + renewals)
    const nestedRenewalDisbursements = nestedTxns.filter(t => t.type === "RENEWAL_DISBURSEMENT");
    const nestedNetDisbursed = (record: any, principal: number) => getRecordedNetDisbursement({ principalAmount: principal, processingFeeCharged: record.processingFeeCharged, processingFeeAmount: record.processingFeeAmount });
    
    const grossTotalDisb = nestedCusts.reduce((sum, c) => sum + nestedNetDisbursed(c, money(c.principal)), 0)
      + nestedRenewalDisbursements.reduce((sum, t) => sum + nestedNetDisbursed(t, money(t.amount)), 0);

    const grossDisbThisMonth = nestedCusts
      .filter(c => c.createdAt >= monthStart && c.createdAt <= monthEnd)
      .reduce((sum, c) => sum + nestedNetDisbursed(c, money(c.principal)), 0)
      + nestedRenewalDisbursements
      .filter(t => t.date >= monthStart && t.date <= monthEnd)
      .reduce((sum, t) => sum + nestedNetDisbursed(t, money(t.amount)), 0);

    const grossDisbToday = nestedCusts
      .filter(c => c.createdAt >= todayStart && c.createdAt <= todayEnd)
      .reduce((sum, c) => sum + nestedNetDisbursed(c, money(c.principal)), 0)
      + nestedRenewalDisbursements
      .filter(t => t.date >= todayStart && t.date <= todayEnd)
      .reduce((sum, t) => sum + nestedNetDisbursed(t, money(t.amount)), 0);

    const totalRenewalMovement = getRenewalCashMovement(grossTotalDisb, nestedRolloverSettlements);
    const monthlyRenewalMovement = getRenewalCashMovement(grossDisbThisMonth, monthlyRolloverSettlements);
    const todayRenewalMovement = getRenewalCashMovement(grossDisbToday, todayRolloverSettlements);
    const totalColl = rawTotalColl + totalRenewalMovement.collected;
    const totalDisb = totalRenewalMovement.distributed;
    const monthlyRev = rawMonthlyRev + monthlyRenewalMovement.collected;
    const collToday = rawCollToday + todayRenewalMovement.collected;
    const disbThisMonth = monthlyRenewalMovement.distributed;
    const disbToday = todayRenewalMovement.distributed;

    // 3. Calculate wallet balances
    let cashColl = 0;
    let phonePeColl = 0;
    nestedCashTxns.forEach(t => {
      const tNotes = t.notes || "";
      const isPhone = tNotes.toUpperCase().includes("PHONE") || t.type === "PHONE";
      if (isPhone) phonePeColl += money(t.amount);
      else cashColl += money(t.amount);
    });

    let disburseCash = 0;
    let disbursePhone = 0;
    nestedCusts.forEach(c => {
      const isPhone = c.disbursementMode === "PHONE";
      const actualDisb = nestedNetDisbursed(c, money(c.principal));
      if (isPhone) disbursePhone += actualDisb;
      else disburseCash += actualDisb;
    });
    nestedRenewalDisbursements.forEach(t => {
      const tNotes = t.notes || "";
      const isPhone = tNotes.toUpperCase().includes("PHONE") || t.type === "PHONE";
      const actualDisb = nestedNetDisbursed(t, money(t.amount));
      if (isPhone) disbursePhone += actualDisb;
      else disburseCash += actualDisb;
    });

    let cashRollover = 0;
    let phonePeRollover = 0;
    nestedRegularTxns.filter(t => t.type === "RENEWAL_CLOSURE").forEach((closure) => {
      const matchingDisbursement = nestedRenewalDisbursements
        .filter((disbursement) => disbursement.customerId === closure.customerId && Math.abs(disbursement.date - closure.date) <= 2)
        .sort((a, b) => Math.abs(a.date - closure.date) - Math.abs(b.date - closure.date))[0];
      const notes = matchingDisbursement?.notes || "";
      const isPhone = notes.toUpperCase().includes("PHONE") || matchingDisbursement?.type === "PHONE";
      if (isPhone) phonePeRollover += money(closure.amount);
      else cashRollover += money(closure.amount);
    });
    const cashWalletBal = cashColl + cashRollover - disburseCash;
    const phonePeWalletBal = phonePeColl + phonePeRollover - disbursePhone;

    // 4. Calculate expenses for nested user
    const nestedExpensesToday = nestedExpenses
      .filter(e => e.date >= todayStart && e.date <= todayEnd)
      .reduce((sum, e) => sum + e.amount, 0);
    const nestedExpensesThisMonth = nestedExpenses
      .filter(e => e.date >= monthStart && e.date <= monthEnd)
      .reduce((sum, e) => sum + e.amount, 0);
    const nestedExpensesTotal = nestedExpenses.reduce((sum, e) => sum + e.amount, 0);

    // 5. Net cash = BF + collectionToday - disbToday - expensesToday
    const nestedNetCash = nestedBfAmount + collToday - disbToday - nestedExpensesToday;

    dashboardAnalytics.totals = {
      totalCollection: totalColl,
      internalRolloverSettlements: nestedRolloverSettlements,
      monthlyRolloverSettlements,
      totalDistributed: totalDisb,
      pendingAmount: pendingAmount, // remains the master's pending amount to show how much is left to collect
      monthlyRevenue: monthlyRev,
      previousMonthlyRevenue: 0,
      customerCount: customers.length,
      activeLoanCount: activeLoans.length,
      distributedThisMonth: disbThisMonth,
      distributedToday: disbToday,
      collectionToday: collToday,
      dueMarksThisMonth: nestedTxns.filter(t => t.type === "DUE" && t.date >= monthStart && t.date <= monthEnd).length,
      totalInvestments: 0,
      totalExpenses: nestedExpensesTotal,
      monthlyInvestments: 0,
      monthlyExpenses: nestedExpensesThisMonth,
      previousMonthlyExpenses: 0,
      netCashPosition: nestedNetCash,
      balancingFund: nestedBfAmount,
      cashWalletBalance: cashWalletBal,
      phonePeWalletBalance: phonePeWalletBal,
      totalWalletFunds: cashWalletBal + phonePeWalletBal,
      repaidThisMonth: monthlyRev,
      activeLentOut: pendingAmount,
      outstandingDues: dueAlerts.reduce((sum, alert) => sum + alert.dueAmount, 0),
    };
    dashboardAnalytics.cashFlowRadar = {
      weeklyScheduledCollections: 0,
      expectedNext7Days: 0,
      expectedNext30Days: 0,
      expectedNext90Days: 0,
      walletBalanceReliable: false,
      onTimePercent: 0,
      minimumReserve: 0,
      investmentPlans: [],
    };

    dashboardAnalytics.recentTransactions = nestedCashTxns
      .sort((a, b) => b.date - a.date)
      .slice(0, 8)
      .map(t => ({
        id: t.id,
        customerId: t.customerId,
        customerName: t.customerName || "Customer",
        villageName: "", 
        amountPaid: t.amount,
        paymentDate: t.date,
        paymentMode: ((t.notes || "").toUpperCase().includes("PHONE") || t.type === "PHONE") ? "PHONE" : "CASH",
        paymentType: t.type === "DUE" ? "DUE" : (t.type === "RENEWAL_CLOSURE" ? "RENEWAL_CLOSURE" : (t.type === "RENEWAL_DISBURSEMENT" ? "RENEWAL_DISBURSEMENT" : "REGULAR")),
      }));
  }

  try {
    memoryAnalyticsCache[cacheKey] = dashboardAnalytics;
    await AsyncStorage.setItem(cacheKey, JSON.stringify(dashboardAnalytics));
  } catch {
    // Cache failures should not block live dashboard data.
  }
  return dashboardAnalytics;
}

export function subscribeDashboardAnalytics(
  userId: string,
  onData: (analytics: DashboardAnalytics) => void,
  onError?: (error: unknown) => void,
  nestedUserId?: string,
  selectedVillageId?: string
): Unsubscribe {
  let cancelled = false;
  let refreshTimer: ReturnType<typeof setTimeout> | null = null;
  let refreshInProgress = false;
  let refreshPending = false;
  const ownerSnapshot: OwnerDashboardSnapshot = {
    complete: false,
    villages: [],
    customers: [],
    loans: [],
    payments: [],
    investments: [],
    expenses: [],
    balancingFund: 0,
    userProfile: {},
    privateFinanceSettings: {},
    investmentPlans: [],
  };
  const ownerSnapshotKeys = new Set<string>();
  const requiredOwnerSnapshotKeys = [
    "villages", "customers", "loans", "payments", "investments", "expenses",
    "balancingFund", "userProfile", "privateFinanceSettings", "investmentPlans",
  ];

  // Immediately emit cached analytics so the dashboard opens instantaneously!
  void getCachedDashboardAnalytics(userId, nestedUserId, selectedVillageId)
    .then((cached) => {
      if (cached && !cancelled) onData(cached);
    })
    .catch((error) => {
      if (!cancelled) onError?.(error);
    });

  const refresh = () => {
    if (refreshTimer) clearTimeout(refreshTimer);
    refreshTimer = setTimeout(() => {
      refreshTimer = null;
      if (cancelled) return;
      if (refreshInProgress) {
        refreshPending = true;
        return;
      }

      refreshInProgress = true;
      getDashboardAnalytics(
        userId,
        nestedUserId,
        selectedVillageId,
        !nestedUserId && ownerSnapshot.complete ? ownerSnapshot : undefined
      )
        .then((analytics) => {
          if (!cancelled) onData(analytics);
        })
        .catch((error) => {
          if (!cancelled) onError?.(error);
        })
        .finally(() => {
          refreshInProgress = false;
          if (refreshPending && !cancelled) {
            refreshPending = false;
            refresh();
          }
        });
    }, 200);
  };

  const watch = (name: string) => {
    // If nested user, standard expenses/investments/balancingFund should fail gracefully without calling onError
    const isCritical = name === "villages" || name === "customers" || name === "loans" || name === "payments";
    return onSnapshot(
      query(collection(db, name), where("userId", "==", userId)),
      refresh,
      (error) => {
        reportAppError(error, `analytics-watch-${name}`);
        if (isCritical || !nestedUserId) {
          onError?.(error);
        }
      }
    );
  };

  const watchNested = (name: string, field: string, val: string) =>
    onSnapshot(query(collection(db, name), where(field, "==", val)), refresh, (error) => {
      reportAppError(error, `nested-analytics-watch-${name}`);
      onError?.(error);
    });

  const unsubs: Unsubscribe[] = [];
  if (!nestedUserId) {
    const acceptOwnerSnapshot = (key: string) => {
      ownerSnapshotKeys.add(key);
      ownerSnapshot.complete = requiredOwnerSnapshotKeys.every((requiredKey) => ownerSnapshotKeys.has(requiredKey));
      if (ownerSnapshot.complete) refresh();
    };
    const reportOwnerSnapshotError = (error: Error, key: string) => {
      reportAppError(error, `dashboard-snapshot-${key}`);
      onError?.(error);
    };
    const collectionKeys = ["villages", "customers", "loans", "payments", "investments", "expenses"] as const;
    for (const key of collectionKeys) {
      unsubs.push(onSnapshot(
        query(collection(db, key), where("userId", "==", userId)),
        (snapshot) => {
          const docs = snapshot.docs.map((docSnap) => ({ ...docSnap.data(), id: docSnap.id }));
          if (key === "villages") ownerSnapshot.villages = docs as Village[];
          else if (key === "customers") ownerSnapshot.customers = docs as Customer[];
          else if (key === "loans") ownerSnapshot.loans = docs as Loan[];
          else if (key === "payments") ownerSnapshot.payments = docs as Payment[];
          else if (key === "investments") ownerSnapshot.investments = docs as Investment[];
          else ownerSnapshot.expenses = docs as Expense[];
          acceptOwnerSnapshot(key);
        },
        (error) => reportOwnerSnapshotError(error, key)
      ));
    }
    unsubs.push(
      onSnapshot(doc(db, "balancingFund", userId), (snapshot) => {
        ownerSnapshot.balancingFund = snapshot.exists() ? money(snapshot.data().amount) : 0;
        acceptOwnerSnapshot("balancingFund");
      }, (error) => reportOwnerSnapshotError(error, "balancingFund")),
      onSnapshot(doc(db, "users", userId), (snapshot) => {
        ownerSnapshot.userProfile = snapshot.exists() ? snapshot.data() : {};
        acceptOwnerSnapshot("userProfile");
      }, (error) => reportOwnerSnapshotError(error, "userProfile")),
      onSnapshot(doc(db, "users", userId, "privateFinance", "settings"), (snapshot) => {
        ownerSnapshot.privateFinanceSettings = snapshot.exists() ? snapshot.data() : {};
        acceptOwnerSnapshot("privateFinanceSettings");
      }, (error) => reportOwnerSnapshotError(error, "privateFinanceSettings")),
      onSnapshot(collection(db, "users", userId, "investmentPlans"), (snapshot) => {
        ownerSnapshot.investmentPlans = snapshot.docs.map((plan) => plan.data() as InvestmentPlan);
        acceptOwnerSnapshot("investmentPlans");
      }, (error) => reportOwnerSnapshotError(error, "investmentPlans"))
    );
  } else {
    unsubs.push(
      watch("villages"),
      watch("customers"),
      watch("loans"),
      watch("payments"),
      watch("investments"),
      watch("expenses"),
      onSnapshot(doc(db, "users", userId), refresh, (error) => onError?.(error)),
      watchNested("nestedTransactions", "nestedUid", nestedUserId),
      watchNested("nestedCustomers", "nestedUserId", nestedUserId),
      watchNested("nestedExpenses", "nestedUid", nestedUserId),
      onSnapshot(
        query(collection(db, "balancingFund"), where("userId", "==", userId)),
        refresh,
        (error) => {
          reportAppError(error, "nested-analytics-balancing-watch");
          // balancingFund watch failure is non-critical for nested user
        }
      )
    );
  }

  refresh();

  return () => {
    cancelled = true;
    if (refreshTimer) clearTimeout(refreshTimer);
    unsubs.forEach((unsub) => unsub());
  };
}
