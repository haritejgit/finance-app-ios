import { DAY_MS, getLoanPrincipalAmount, isRealCollectionPayment, money, startOfDay, toMillis } from "./business-logic.ts";
import type { Loan, Payment } from "./types";

const WEEK_MS = 7 * DAY_MS;

export type LoanOverdueSummary = {
  dueCount: number;
  dueAmount: number;
  lastDueDate: number;
  weeklyAmount: number;
};

function paymentWeekIndex(payment: Payment, loan: Loan, loanStart: number): number {
  const savedWeek = Number(payment.weekNumber ?? 0);
  if (savedWeek > 0) return savedWeek - 1;
  const diff = startOfDay(toMillis(payment.paymentDate)) - loanStart;
  return diff <= 0 ? 0 : Math.max(0, Math.ceil(diff / WEEK_MS) - 1);
}

/**
 * Treat payments as installment credits in date order. Any extra amount clears
 * the oldest unpaid installments first, so a double payment offsets an earlier
 * missed week instead of leaving a stale overdue count.
 */
export function calculateLoanOverdue(
  loan: Loan & Record<string, any>,
  payments: (Payment & Record<string, any>)[],
  asOf = Date.now()
): LoanOverdueSummary {
  const principal = getLoanPrincipalAmount(loan);
  const totalPayable = Math.max(0, money(loan.totalPayable ?? loan.total_payable) || principal * 1.2);
  const balance = Math.max(0, money(loan.balanceAmount ?? loan.balance_amount));
  const weeklyAmount = principal > 0 ? Math.max(1, Math.round(principal / 10)) : 0;
  const loanStart = startOfDay(toMillis(loan.startDate ?? loan.start_date));
  if (!loanStart || weeklyAmount <= 0 || balance <= 0 || totalPayable <= 0) {
    return { dueCount: 0, dueAmount: 0, lastDueDate: 0, weeklyAmount: Math.min(balance, weeklyAmount) };
  }

  const matching = payments
    .filter((payment) => payment.loanId === loan.id && toMillis(payment.paymentDate ?? (payment as any).payment_date) <= asOf)
    .sort((a, b) => toMillis(a.paymentDate) - toMillis(b.paymentDate));
  let amountSettled = 0;
  let highestExplicitDueWeek = -1;
  let lastExplicitDueDate = 0;
  matching.forEach((payment) => {
    const kind = payment.paymentType ?? (payment as any).payment_type ?? payment.type;
    if (kind === "DUE") {
      const weekIndex = paymentWeekIndex(payment, loan, loanStart);
      highestExplicitDueWeek = Math.max(highestExplicitDueWeek, weekIndex);
      lastExplicitDueDate = Math.max(lastExplicitDueDate, toMillis(payment.paymentDate));
    } else if (isRealCollectionPayment(payment)) {
      amountSettled += Math.max(0, money(payment.amountPaid ?? (payment as any).amount_paid ?? payment.amount));
    }
  });

  const completedWeeks = Math.max(0, Math.floor((startOfDay(asOf) - loanStart) / WEEK_MS));
  const scheduledInstallments = Math.min(
    Math.ceil(totalPayable / weeklyAmount),
    Math.max(completedWeeks, highestExplicitDueWeek + 1)
  );
  const scheduledAmount = Math.min(totalPayable, scheduledInstallments * weeklyAmount);
  const unpaidScheduledAmount = Math.max(0, scheduledAmount - amountSettled);
  const dueCount = Math.ceil(Math.max(0, unpaidScheduledAmount - 0.001) / weeklyAmount);
  const dueAmount = Math.min(balance, unpaidScheduledAmount);
  const lastScheduledDueDate = scheduledInstallments > 0
    ? loanStart + scheduledInstallments * WEEK_MS - 1
    : 0;

  return {
    dueCount,
    dueAmount,
    lastDueDate: dueCount > 0 ? Math.max(lastExplicitDueDate, lastScheduledDueDate) : 0,
    weeklyAmount: Math.min(balance, weeklyAmount),
  };
}
