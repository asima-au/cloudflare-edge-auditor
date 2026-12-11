// Double-entry journals. Every processed transaction becomes a journal whose
// debits equal its credits to the cent; a journal that does not balance is
// rejected before anything is written.

import { assertCents, type Cents } from "./money";
import type { Evaluation } from "./rules-engine";
import type { TransactionInput } from "./schemas";

export const ACCOUNTS = {
  bank: "1000 Bank",
  receivables: "1100 Accounts receivable",
  gstPaid: "1210 GST paid (input tax credits)",
  fixedAssets: "1500 Plant and equipment",
  payables: "2000 Accounts payable",
  wagesPayable: "2100 Wages payable",
  gstCollected: "2200 GST collected",
  paygWithholding: "2300 PAYG withholding payable",
  noAbnWithholding: "2310 No-ABN withholding payable",
  superPayable: "2400 Superannuation payable",
  sales: "4000 Sales",
  otherIncome: "4900 Other income (out of scope)",
  expenses: "6000 Operating expenses",
  entertainment: "6100 Entertainment (non-deductible unless FBT)",
  wages: "6500 Wages and salaries",
  superExpense: "6510 Superannuation guarantee",
} as const;

export interface JournalLine {
  account: string;
  debitCents: Cents;
  creditCents: Cents;
  memo: string;
}

export class UnbalancedJournalError extends Error {
  override name = "UnbalancedJournalError";
}

function dr(account: string, cents: Cents, memo: string): JournalLine {
  return { account, debitCents: cents, creditCents: 0, memo };
}
function cr(account: string, cents: Cents, memo: string): JournalLine {
  return { account, debitCents: 0, creditCents: cents, memo };
}

/** Builds the journal for an evaluated transaction and proves it balances. */
export function buildJournal(tx: TransactionInput, ev: Evaluation): JournalLine[] {
  const settled = Boolean(tx.paidDate);
  let lines: JournalLine[] = [];

  if (tx.kind === "payroll") {
    const p = tx.payroll!;
    const sg = ev.superResult?.sgCents ?? 0;
    lines = [
      dr(ACCOUNTS.wages, p.grossCents, "gross pay"),
      cr(ACCOUNTS.paygWithholding, p.withheldCents, "PAYG withheld"),
      cr(settled ? ACCOUNTS.bank : ACCOUNTS.wagesPayable, p.grossCents - p.withheldCents, "net pay"),
      dr(ACCOUNTS.superExpense, sg, "super guarantee"),
      cr(ACCOUNTS.superPayable, sg, `super due ${ev.superResult?.dueDate ?? ""}`),
    ];
  } else if (tx.kind === "sale") {
    lines.push(dr(settled ? ACCOUNTS.bank : ACCOUNTS.receivables, ev.totals.inclCents, "sale total"));
    for (const l of ev.lines) {
      lines.push(cr(l.gstTreatment === "out_of_scope" ? ACCOUNTS.otherIncome : ACCOUNTS.sales, l.exclCents, `line ${l.index} (${l.gstTreatment})`));
      lines.push(cr(ACCOUNTS.gstCollected, l.gstCents, `line ${l.index} GST`));
    }
  } else {
    for (const l of ev.lines) {
      const account =
        l.category === "capital" || l.category === "motor_vehicle" ? ACCOUNTS.fixedAssets
        : l.category === "entertainment" || l.category === "meal_entertainment" ? ACCOUNTS.entertainment
        : ACCOUNTS.expenses;
      lines.push(dr(account, l.costCents, `line ${l.index} (${l.gstTreatment})`));
      lines.push(dr(ACCOUNTS.gstPaid, l.creditClaimableCents, `line ${l.index} GST credit`));
    }
    const withheld = ev.withholding.required ? ev.withholding.amountCents : 0;
    lines.push(cr(ACCOUNTS.noAbnWithholding, withheld, "47% withheld, no ABN"));
    lines.push(cr(settled ? ACCOUNTS.bank : ACCOUNTS.payables, ev.totals.inclCents - withheld, "amount payable to supplier"));
  }

  // Credit/adjustment notes reverse the journal.
  if (ev.sign === -1) lines = lines.map((l) => ({ ...l, debitCents: l.creditCents, creditCents: l.debitCents }));
  const nonZero = lines.filter((l) => l.debitCents !== 0 || l.creditCents !== 0);
  assertBalanced(nonZero);
  return nonZero;
}

export function assertBalanced(lines: readonly JournalLine[]): void {
  if (lines.length < 2) throw new UnbalancedJournalError("a journal needs at least two lines");
  let debits = 0;
  let credits = 0;
  for (const l of lines) {
    assertCents(l.debitCents, "debit");
    assertCents(l.creditCents, "credit");
    if (l.debitCents < 0 || l.creditCents < 0) throw new UnbalancedJournalError(`negative amount on ${l.account}`);
    if ((l.debitCents > 0) === (l.creditCents > 0)) throw new UnbalancedJournalError(`line on ${l.account} must be either a debit or a credit`);
    debits += l.debitCents;
    credits += l.creditCents;
  }
  if (debits !== credits) throw new UnbalancedJournalError(`debits ${debits} ≠ credits ${credits}`);
}
