import test from "node:test";
import assert from "node:assert/strict";
import { isCashCollectionPayment, isRealCollectionPayment } from "../src/business-logic.ts";
import { calculateLoanOverdue } from "../src/overdue-calculation.ts";
import { calculateWalletBalances } from "../src/wallet-balances.ts";

const DAY = 24 * 60 * 60 * 1000;
const loan = {
  id: "loan-1",
  customerId: "customer-1",
  startDate: Date.UTC(2026, 0, 5),
  principalAmount: 10_000,
  totalPayable: 12_000,
  balanceAmount: 10_000,
  status: "ACTIVE",
};

test("renewal closure settles the loan but is excluded from cash collection", () => {
  const closure = { paymentType: "RENEWAL_CLOSURE", amountPaid: 1_000 };
  assert.equal(isRealCollectionPayment(closure), true);
  assert.equal(isCashCollectionPayment(closure), false);
  assert.equal(isCashCollectionPayment({ paymentType: "REGULAR", amountPaid: 1_000 }), true);
  assert.equal(isCashCollectionPayment({ paymentType: "DUE", amountPaid: 0 }), false);
});

test("wallet roll-forward keeps renewal offsets separate from cash collected", () => {
  const balances = calculateWalletBalances(
    { cashOpeningBalance: 0, phonePeOpeningBalance: 0, walletOpeningDate: loan.startDate },
    [{ ...loan, processingFeeCharged: true, disbursement_mode: "CASH" }],
    [
      { loanId: loan.id, paymentDate: loan.startDate, paymentMode: "CASH", paymentType: "REGULAR", amountPaid: 2_000 },
      { loanId: "old-loan", paymentDate: loan.startDate, paymentMode: "CASH", paymentType: "RENEWAL_CLOSURE", amountPaid: 1_000 },
    ],
    [],
    [],
  );

  assert.equal(balances.cash.collected, 2_000);
  assert.equal(balances.cash.rolloverSettlements, 1_000);
  assert.equal(balances.cash.current, 2_000 + 1_000 - 9_800);
});

test("double payment clears the oldest two missed installments", () => {
  const payments = [{
    loanId: loan.id,
    paymentDate: loan.startDate + 2 * 7 * DAY,
    weekNumber: 2,
    paymentType: "REGULAR",
    amountPaid: 2_000,
  }];

  const overdue = calculateLoanOverdue(loan, payments, loan.startDate + 3 * 7 * DAY);
  assert.equal(overdue.dueCount, 1);
  assert.equal(overdue.dueAmount, 1_000);
});

test("a double payment made at the second week clears both the missed and current week", () => {
  const payments = [{
    loanId: loan.id,
    paymentDate: loan.startDate + 2 * 7 * DAY,
    weekNumber: 2,
    paymentType: "REGULAR",
    amountPaid: 2_000,
  }];

  const overdue = calculateLoanOverdue(loan, payments, loan.startDate + 2 * 7 * DAY);
  assert.equal(overdue.dueCount, 0);
  assert.equal(overdue.dueAmount, 0);
});

test("unpaid installments remain due and are capped at the current loan balance", () => {
  const overdue = calculateLoanOverdue({ ...loan, balanceAmount: 1_500 }, [], loan.startDate + 3 * 7 * DAY);
  assert.equal(overdue.dueCount, 3);
  assert.equal(overdue.dueAmount, 1_500);
});

test("partial payments reduce the overdue amount without clearing a whole installment", () => {
  const overdue = calculateLoanOverdue(loan, [{
    loanId: loan.id,
    paymentDate: loan.startDate + 2 * 7 * DAY,
    paymentType: "REGULAR",
    amountPaid: 500,
  }], loan.startDate + 3 * 7 * DAY);
  assert.equal(overdue.dueCount, 3);
  assert.equal(overdue.dueAmount, 2_500);
});
