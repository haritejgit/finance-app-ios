export type SummaryDueAlert = {
  dueAmount?: unknown;
  dueCount?: unknown;
};

export type SummaryRoute = {
  target?: unknown;
  collected?: unknown;
};

export type DashboardSummaryInput = {
  totals: {
    collectionToday?: unknown;
    pendingAmount?: unknown;
    monthlyRevenue?: unknown;
    previousMonthlyRevenue?: unknown;
    totalCollection?: unknown;
    netCashPosition?: unknown;
  };
  dueAlerts?: SummaryDueAlert[];
  dueAlertSummary?: { overdueAmount?: unknown; customerCount?: unknown; dueMarkCount?: unknown };
  routeProgresses?: Record<string, SummaryRoute>;
  weeklyTrend?: { collection?: unknown }[];
};

export type DashboardSummary = {
  collectedToday: number;
  outstanding: number;
  collectedThisMonth: number;
  currentAmount: number;
  overdueAmount: number;
  overdueCustomerCount: number;
  dueMarkCount: number;
  routeTarget: number;
  routeCollected: number;
  routeCollectionRatePercent: number | null;
  monthlyChangeAmount: number;
  monthlyChangePercent: number | null;
  weeklyChangeAmount: number;
  weeklyChangePercent: number | null;
};

function finiteAmount(value: unknown): number {
  const amount = Number(value);
  return Number.isFinite(amount) ? amount : 0;
}

function changePercent(current: number, previous: number): number | null {
  if (!Number.isFinite(current) || !Number.isFinite(previous) || previous <= 0) return null;
  return ((current - previous) / previous) * 100;
}

export function summarizeDueAlerts(alerts: SummaryDueAlert[]): {
  overdueAmount: number;
  customerCount: number;
  dueMarkCount: number;
} {
  const overdueCustomers = alerts.filter((item) => finiteAmount(item.dueCount) > 0);
  return {
    overdueAmount: alerts.reduce((sum, item) => sum + Math.max(0, finiteAmount(item.dueAmount)), 0),
    customerCount: overdueCustomers.length,
    dueMarkCount: overdueCustomers.reduce((sum, item) => sum + Math.max(0, finiteAmount(item.dueCount)), 0),
  };
}

export function calculateDashboardSummary(
  input: DashboardSummaryInput,
  routeKey: string
): DashboardSummary {
  const totals = input.totals;
  const route = input.routeProgresses?.[routeKey];
  const routeTarget = Math.max(0, finiteAmount(route?.target));
  const routeCollected = Math.max(0, finiteAmount(route?.collected));
  const collectedThisMonth = Math.max(0, finiteAmount(totals.monthlyRevenue));
  const previousMonth = Math.max(0, finiteAmount(totals.previousMonthlyRevenue));
  const weekly = input.weeklyTrend ?? [];
  const thisWeek = Math.max(0, finiteAmount(weekly[weekly.length - 1]?.collection));
  const previousWeek = Math.max(0, finiteAmount(weekly[weekly.length - 2]?.collection));
  const dueAlerts = input.dueAlerts ?? [];
  const dueAlertSummary = input.dueAlertSummary;

  return {
    collectedToday: Math.max(0, finiteAmount(totals.collectionToday)),
    outstanding: Math.max(0, finiteAmount(totals.pendingAmount)),
    collectedThisMonth,
    currentAmount: finiteAmount(totals.netCashPosition),
    overdueAmount: Math.max(0, finiteAmount(dueAlertSummary?.overdueAmount ?? dueAlerts.reduce((sum, item) => sum + Math.max(0, finiteAmount(item.dueAmount)), 0))),
    overdueCustomerCount: Math.max(0, finiteAmount(dueAlertSummary?.customerCount ?? dueAlerts.filter((item) => finiteAmount(item.dueCount) > 0).length)),
    dueMarkCount: Math.max(0, finiteAmount(dueAlertSummary?.dueMarkCount ?? dueAlerts.reduce((sum, item) => sum + Math.max(0, finiteAmount(item.dueCount)), 0))),
    routeTarget,
    routeCollected,
    routeCollectionRatePercent: routeTarget > 0 ? (routeCollected / routeTarget) * 100 : null,
    monthlyChangeAmount: collectedThisMonth - previousMonth,
    monthlyChangePercent: changePercent(collectedThisMonth, previousMonth),
    weeklyChangeAmount: thisWeek - previousWeek,
    weeklyChangePercent: changePercent(thisWeek, previousWeek),
  };
}

export function formatCompactRupees(amount: number): string {
  if (!Number.isFinite(amount)) return "—";
  return new Intl.NumberFormat("en-IN", {
    style: "currency",
    currency: "INR",
    notation: "compact",
    maximumFractionDigits: 1,
  }).format(amount);
}
