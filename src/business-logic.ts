import type { Loan } from "./types";
import { calculateNetDisbursement, getRecordedNetDisbursement } from "./processing-fee.ts";
import { parseSafariDateMillis } from "./safari-date.ts";

export const DAY_MS = 24 * 60 * 60 * 1000;
export const WEEK_MS = 7 * DAY_MS;

export function toMillis(value: any): number {
  if (typeof value === "number") return Number.isFinite(value) ? value : 0;
  if (typeof value === "string" && /^\d+$/.test(value)) {
    const timestamp = Number(value);
    return Number.isFinite(timestamp) ? timestamp : 0;
  }
  if (value instanceof Date) return Number.isFinite(value.getTime()) ? value.getTime() : 0;
  if (typeof value?.toMillis === "function") {
    const timestamp = value.toMillis();
    return Number.isFinite(timestamp) ? timestamp : 0;
  }
  if (typeof value?.seconds === "number") return Number.isFinite(value.seconds) ? value.seconds * 1000 : 0;
  return parseSafariDateMillis(value);
}

export function money(value: any): number {
  const amount = Number(value);
  return Number.isFinite(amount) ? amount : 0;
}

export function startOfDay(ts: number): number {
  if (!ts || !Number.isFinite(ts)) return 0;
  const d = new Date(ts);
  d.setHours(0, 0, 0, 0);
  return d.getTime();
}

export function endOfDay(ts: number): number {
  const s = startOfDay(ts);
  return s ? s + DAY_MS - 1 : 0;
}

export function startOfMonth(offset = 0): number {
  const d = new Date();
  d.setMonth(d.getMonth() + offset, 1);
  d.setHours(0, 0, 0, 0);
  return d.getTime();
}

export function endOfMonth(offset = 0): number {
  const d = new Date();
  d.setMonth(d.getMonth() + offset + 1, 0);
  d.setHours(23, 59, 59, 999);
  return d.getTime();
}

export function weekStart(ts: number): number {
  if (!ts || !Number.isFinite(ts)) return 0;
  const d = new Date(ts);
  const day = d.getDay();
  const diff = d.getDate() - day + (day === 0 ? -6 : 1);
  d.setDate(diff);
  d.setHours(0, 0, 0, 0);
  return d.getTime();
}

export function getLoanPrincipalAmount(loan?: Partial<Loan> & Record<string, any> | null): number {
  if (!loan) return 0;
  return money(loan.principalAmount ?? loan.principal_amount ?? loan.loanAmount ?? loan.amount);
}

export function calculateDisbursedAmount(loanAmount: number): number {
  return calculateNetDisbursement(money(loanAmount));
}

export function getNetDistributedAmount(amount: number): number {
  return calculateDisbursedAmount(amount);
}

export function getLoanDistributedAmount(loan?: Partial<Loan> & Record<string, any> | null): number {
  if (!loan) return 0;
  return getRecordedNetDisbursement(loan as any);
}

export function isRealCollectionPayment(payment?: Record<string, any> | null): boolean {
  if (!payment) return false;
  const kind = payment.paymentType ?? payment.payment_type ?? payment.type ?? "REGULAR";
  if (kind === "DUE") {
    return Number(payment.amountPaid || payment.amount_paid || 0) > 0;
  }
  if (kind === "RENEWAL_CLOSURE") return true;
  return kind === "REGULAR" || kind === "CASH" || kind === "PHONE";
}

/** Cash received by the business; renewal closures settle a loan internally. */
export function isCashCollectionPayment(payment?: Record<string, any> | null): boolean {
  if (!payment) return false;
  const kind = payment.paymentType ?? payment.payment_type ?? payment.type ?? "REGULAR";
  if (kind === "RENEWAL_CLOSURE" || kind === "RENEWAL_DISBURSEMENT") return false;
  return isRealCollectionPayment(payment);
}

/** Split a renewal's new-loan cash and old-balance settlement into actual cash movement. */
export function getRenewalCashMovement(disbursed: number, closureSettlement: number): { collected: number; distributed: number } {
  const netDisbursed = money(disbursed) - money(closureSettlement);
  return {
    collected: Math.max(0, -netDisbursed),
    distributed: Math.max(0, netDisbursed),
  };
}

export function loanWeekIndex(loanStartDate: number, targetDate: number): number {
  const start = startOfDay(loanStartDate);
  const target = startOfDay(targetDate);
  if (!start || !target || target < start) return -1;
  return Math.floor((target - start) / WEEK_MS);
}

export function loanWeekNumber(loanStartDate: number, targetDate: number): number {
  const index = loanWeekIndex(loanStartDate, targetDate);
  return index < 0 ? 0 : index + 1;
}

export function uniqueById<T extends { id?: string }>(items: T[]): T[] {
  if (!Array.isArray(items)) return [];
  const seen = new Set<string>();
  return items.filter((item, index) => {
    if (!item) return false;
    const key = item.id || `missing:${index}`;
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}

export { formatLoanDisbursementWeekCell } from "./excel-format.ts";



