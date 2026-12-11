// Deterministic Australian tax rules. Pure functions: no I/O, no clock, no AI.
// Same input, same output, which is what an audit trail needs. The AI tier
// (ai-auditor.ts) may only fill in a line's GST treatment/category when these
// rules cannot; it never computes or changes an amount.

import { isValidAbn, normalizeAbn } from "./abn";
import { applyBps, assertCents, divRoundHalfUp, sumCents, type Cents } from "./money";
import type { Category, GstTreatment, PayrollInput, TaxInvoiceInput, TransactionInput } from "./schemas";
import {
  PAYDAY_SUPER_BUSINESS_DAYS,
  PAYDAY_SUPER_START,
  TAX_TABLES,
  financialYearOf,
  tableFor,
  type FinancialYear,
  type TaxTable,
} from "./tax-tables";

// ───────────────────────────── Findings ─────────────────────────────

export type Severity = "info" | "warning" | "error";
export interface Finding {
  code: string;
  severity: Severity;
  message: string;
}

// ─────────────────────── GST registration ───────────────────────

export type EntityType = "standard" | "nfp" | "taxi_rideshare";

export function gstRegistrationThreshold(entity: EntityType, fy: FinancialYear): Cents {
  const t = TAX_TABLES[fy].gstRegistration;
  return entity === "nfp" ? t.nonProfitCents : entity === "taxi_rideshare" ? t.taxiRideSourcingCents : t.standardCents;
}

/**
 * Registration is required when current or projected GST turnover reaches the
 * threshold. Taxi and ride-sourcing drivers must register whatever their turnover.
 */
export function gstRegistrationRequired(
  entity: EntityType,
  currentTurnoverCents: Cents,
  projectedTurnoverCents: Cents,
  fy: FinancialYear,
): boolean {
  assertCents(currentTurnoverCents);
  assertCents(projectedTurnoverCents);
  if (entity === "taxi_rideshare") return true;
  const threshold = gstRegistrationThreshold(entity, fy);
  return currentTurnoverCents >= threshold || projectedTurnoverCents >= threshold;
}

// ───────────────────────── BAS obligations ─────────────────────────

export interface BasObligations {
  frequency: "monthly" | "quarterly";
  /** Cash accounting is only available below $10M GST turnover. */
  cashBasisAllowed: boolean;
  simplerBasEligible: boolean;
}

export function basObligations(gstTurnoverCents: Cents, fy: FinancialYear): BasObligations {
  assertCents(gstTurnoverCents);
  const t = TAX_TABLES[fy].bas;
  const small = gstTurnoverCents < t.smallBusinessBelowCents;
  return {
    frequency: gstTurnoverCents >= t.monthlyFromCents ? "monthly" : "quarterly",
    cashBasisAllowed: small,
    simplerBasEligible: small,
  };
}

// ───────────────────────────── Dates ─────────────────────────────

/**
 * National public holidays only: a business day also excludes holidays in the
 * place concerned, so pass the tenant's state holidays to the date functions.
 * Substitute days are included where every state observes them.
 */
export const NATIONAL_PUBLIC_HOLIDAYS: ReadonlySet<string> = new Set([
  "2026-01-01", "2026-01-26", "2026-04-03", "2026-04-06", "2026-12-25", "2026-12-28",
  "2027-01-01", "2027-01-26", "2027-03-26", "2027-03-29", "2027-12-27", "2027-12-28",
]);

function parseDate(iso: string): Date {
  const d = new Date(`${iso}T00:00:00Z`);
  if (Number.isNaN(d.getTime())) throw new RangeError(`invalid date ${iso}`);
  return d;
}
const fmt = (d: Date): string => d.toISOString().slice(0, 10);

export function isBusinessDay(iso: string, extraHolidays: ReadonlySet<string> = new Set()): boolean {
  const day = parseDate(iso).getUTCDay();
  return day !== 0 && day !== 6 && !NATIONAL_PUBLIC_HOLIDAYS.has(iso) && !extraHolidays.has(iso);
}

export function addBusinessDays(iso: string, n: number, extraHolidays: ReadonlySet<string> = new Set()): string {
  const d = parseDate(iso);
  let added = 0;
  while (added < n) {
    d.setUTCDate(d.getUTCDate() + 1);
    if (isBusinessDay(fmt(d), extraHolidays)) added++;
  }
  return fmt(d);
}

export function nextBusinessDayOnOrAfter(iso: string, extraHolidays: ReadonlySet<string> = new Set()): string {
  const d = parseDate(iso);
  while (!isBusinessDay(fmt(d), extraHolidays)) d.setUTCDate(d.getUTCDate() + 1);
  return fmt(d);
}

/**
 * BAS due date for a period ending on `periodEnd`.
 * Quarterly: 28 Oct, 28 Feb, 28 Apr, 28 Jul; lodged electronically by a tax
 * agent: 25 Nov, 28 Feb, 26 May, 25 Aug. Monthly: the 21st of the next month.
 * A due date on a weekend or public holiday moves to the next business day.
 */
export function basDueDate(
  periodEnd: string,
  frequency: "monthly" | "quarterly",
  agentLodged: boolean,
  extraHolidays: ReadonlySet<string> = new Set(),
): string {
  const end = parseDate(periodEnd);
  const y = end.getUTCFullYear();
  const m = end.getUTCMonth() + 1; // 1-12
  const lastDay = new Date(Date.UTC(y, m, 0)).getUTCDate();
  if (end.getUTCDate() !== lastDay) throw new RangeError(`period must end on the last day of a month: ${periodEnd}`);

  let due: string;
  if (frequency === "monthly") {
    const next = new Date(Date.UTC(y, m, 21));
    due = fmt(next);
  } else {
    const q: Record<number, [number, number, number, number, number, number]> = {
      // month-end → [dueYearOffset, month, day, agentYearOffset, agentMonth, agentDay]
      9: [0, 10, 28, 0, 11, 25],
      12: [1, 2, 28, 1, 2, 28],
      3: [0, 4, 28, 0, 5, 26],
      6: [0, 7, 28, 0, 8, 25],
    };
    const row = q[m];
    if (!row) throw new RangeError(`quarterly periods end in Mar, Jun, Sep or Dec: ${periodEnd}`);
    const [yo, mo, da, ayo, amo, ada] = row;
    due = agentLodged
      ? `${y + ayo}-${String(amo).padStart(2, "0")}-${String(ada).padStart(2, "0")}`
      : `${y + yo}-${String(mo).padStart(2, "0")}-${String(da).padStart(2, "0")}`;
  }
  return nextBusinessDayOnOrAfter(due, extraHolidays);
}

// ───────────────────────────── ABN ─────────────────────────────

export function validateAbn(abn: string | undefined): Finding | null {
  if (!abn) return null;
  return isValidAbn(abn)
    ? null
    : { code: "ABN_INVALID", severity: "error", message: `ABN ${normalizeAbn(abn)} fails the ABN checksum (mod 89)` };
}

// ───────────────────────────── GST ─────────────────────────────

export type RoundingMethod = "invoice" | "supply";

export interface LineAmounts {
  inclCents: Cents;
  gstCents: Cents;
  exclCents: Cents;
}

function lineAmounts(amount: Cents, taxable: boolean, includesGst: boolean): LineAmounts {
  assertCents(amount);
  if (!taxable) return { inclCents: amount, gstCents: 0, exclCents: amount };
  if (includesGst) {
    const gst = divRoundHalfUp(amount, 11);
    return { inclCents: amount, gstCents: gst, exclCents: amount - gst };
  }
  const gst = divRoundHalfUp(amount, 10);
  return { inclCents: amount + gst, gstCents: gst, exclCents: amount };
}

/**
 * GST per line under either ATO rounding method:
 *  - "supply": round each taxable line to the cent, then add.
 *  - "invoice": add the taxable lines, round the total once. Lines are then
 *    adjusted (largest taxable line absorbs the cent difference) so they
 *    still sum to the rounded invoice total.
 */
export function computeGst(
  lines: ReadonlyArray<{ amountCents: Cents; taxable: boolean }>,
  amountsIncludeGst: boolean,
  method: RoundingMethod,
): LineAmounts[] {
  const out = lines.map((l) => lineAmounts(l.amountCents, l.taxable, amountsIncludeGst));
  if (method === "supply") return out;

  const taxableIdx = lines.flatMap((l, i) => (l.taxable ? [i] : []));
  if (taxableIdx.length === 0) return out;
  const taxableTotal = sumCents(taxableIdx.map((i) => lines[i]!.amountCents));
  const invoiceGst = divRoundHalfUp(taxableTotal, amountsIncludeGst ? 11 : 10);
  const diff = invoiceGst - sumCents(taxableIdx.map((i) => out[i]!.gstCents));
  if (diff !== 0) {
    const largest = taxableIdx.reduce((a, b) => (lines[b]!.amountCents > lines[a]!.amountCents ? b : a));
    const l = out[largest]!;
    const gst = l.gstCents + diff;
    out[largest] = amountsIncludeGst
      ? { inclCents: l.inclCents, gstCents: gst, exclCents: l.inclCents - gst }
      : { inclCents: l.exclCents + gst, gstCents: gst, exclCents: l.exclCents };
  }
  return out;
}

// ─────────────────────────── Tax invoices ───────────────────────────

export type InvoiceRequirement = "receipt" | "tax_invoice" | "tax_invoice_with_buyer";

export interface InvoiceCheck {
  requirement: InvoiceRequirement;
  missing: string[];
  compliant: boolean;
}

/** What a purchase of `totalInclCents` needs before its GST credit can be claimed. */
export function invoiceRequirement(totalInclCents: Cents, table: TaxTable): InvoiceRequirement {
  if (totalInclCents <= table.taxInvoice.receiptOnlyUpToCents) return "receipt";
  return totalInclCents >= table.taxInvoice.buyerIdentityFromCents ? "tax_invoice_with_buyer" : "tax_invoice";
}

/** The seven elements of a tax invoice, plus buyer identity at $1,000 or more. */
export function checkTaxInvoice(
  inv: TaxInvoiceInput | undefined,
  totalInclCents: Cents,
  hasTaxableLines: boolean,
  table: TaxTable,
): InvoiceCheck {
  const requirement = invoiceRequirement(totalInclCents, table);
  if (requirement === "receipt") return { requirement, missing: [], compliant: true };
  if (!inv) return { requirement, missing: ["tax invoice not supplied"], compliant: false };

  const missing: string[] = [];
  if (!inv.labelledTaxInvoice) missing.push("document is not identified as a tax invoice");
  if (!inv.sellerName) missing.push("seller's identity");
  if (!inv.sellerAbn) missing.push("seller's ABN");
  else if (!isValidAbn(inv.sellerAbn)) missing.push("seller's ABN (fails checksum)");
  if (!inv.issueDate) missing.push("date of issue");
  if (!inv.itemsDescribed) missing.push("description, quantity and price of items sold");
  if (hasTaxableLines && inv.gstShownCents === undefined) missing.push("GST amount payable");
  if (!inv.taxableExtentShown) missing.push("extent to which each sale is taxable");
  if (requirement === "tax_invoice_with_buyer") {
    const buyerOk = Boolean(inv.buyerName) || (inv.buyerAbn !== undefined && isValidAbn(inv.buyerAbn));
    if (!buyerOk) missing.push("buyer's identity or ABN (required at $1,000 or more)");
  }
  return { requirement, missing, compliant: missing.length === 0 };
}

// ───────────────────────── No-ABN withholding ─────────────────────────

export interface Withholding {
  required: boolean;
  amountCents: Cents;
  reason: string;
}

/**
 * Pay-as-you-go withholding when a supplier has not quoted a valid ABN:
 * 47% of the payment, when the supply exceeds $75 excluding GST, unless the
 * supplier gave a "Statement by a supplier" (hobby, private or domestic, etc.).
 * Rounded to the nearest cent, half up (the ATO publishes no other rounding rule for it).
 */
export function noAbnWithholding(
  tx: Pick<TransactionInput, "kind" | "counterparty">,
  totalInclCents: Cents,
  totalExclCents: Cents,
  table: TaxTable,
): Withholding {
  const none = (reason: string): Withholding => ({ required: false, amountCents: 0, reason });
  if (tx.kind !== "purchase") return none("not a payment to a supplier");
  if (tx.counterparty.abn && isValidAbn(tx.counterparty.abn)) return none("supplier quoted a valid ABN");
  if (tx.counterparty.statementBySupplier) return none("supplier gave a Statement by a supplier");
  if (totalExclCents <= table.noAbnWithholding.thresholdExclGstCents) return none("supply is $75 or less excluding GST");
  return {
    required: true,
    amountCents: applyBps(totalInclCents, table.noAbnWithholding.rateBps),
    reason: tx.counterparty.abn ? "supplier's ABN fails the checksum" : "supplier did not quote an ABN",
  };
}

// ─────────────────────── Depreciation and cars ───────────────────────

export interface CarLimitResult {
  /** The GST credit on a car is capped at 1/11 of the car limit. */
  maxCreditCents: Cents;
  /** Cost base for depreciation, capped at the car limit, less GST credits claimed. */
  depreciableCostCents: Cents;
  limitApplied: boolean;
}

export function applyCarLimit(costInclCents: Cents, creditClaimedCents: Cents, table: TaxTable): CarLimitResult {
  assertCents(costInclCents);
  assertCents(creditClaimedCents);
  const capped = Math.min(costInclCents, table.carLimitCents);
  return {
    maxCreditCents: divRoundHalfUp(table.carLimitCents, 11),
    depreciableCostCents: capped - creditClaimedCents,
    limitApplied: costInclCents > table.carLimitCents,
  };
}

/** Small business (aggregated turnover under $10M): assets costing under $20,000 are written off at once. */
export function instantAssetWriteOffEligible(costForTaxCents: Cents, aggregatedTurnoverCents: Cents, table: TaxTable): boolean {
  assertCents(costForTaxCents);
  assertCents(aggregatedTurnoverCents);
  const t = table.instantAssetWriteOff;
  return aggregatedTurnoverCents < t.aggregatedTurnoverBelowCents && costForTaxCents < t.costBelowCents;
}

// ──────────────────── Super guarantee and Payday Super ────────────────────

export interface SuperResult {
  sgCents: Cents;
  /** OTE in this pay that counted towards SG (after the maximum contribution base). */
  oteSubjectCents: Cents;
  dueDate: string;
  regime: "payday" | "quarterly";
}

/** Quarterly SG due dates (before Payday Super): 28 days after each quarter. */
function quarterlySuperDue(payday: string): string {
  const d = parseDate(payday);
  const y = d.getUTCFullYear();
  const m = d.getUTCMonth() + 1;
  if (m <= 3) return `${y}-04-28`;
  if (m <= 6) return `${y}-07-28`;
  if (m <= 9) return `${y}-10-28`;
  return `${y + 1}-01-28`;
}

export function superGuarantee(p: PayrollInput, extraHolidays: ReadonlySet<string> = new Set()): SuperResult {
  const table = tableFor(p.payday);
  const base = table.superGuarantee.maxContributionBase.cents;
  const remaining = Math.max(0, base - p.priorOteInPeriodCents);
  const subject = Math.min(p.oteCents, remaining);
  const sg = applyBps(subject, table.superGuarantee.rateBps);
  const payday = p.payday >= PAYDAY_SUPER_START && table.superGuarantee.paydaySuper;
  return {
    sgCents: sg,
    oteSubjectCents: subject,
    regime: payday ? "payday" : "quarterly",
    // Payday Super: the fund must RECEIVE it within 7 business days of payday.
    dueDate: payday
      ? addBusinessDays(p.payday, PAYDAY_SUPER_BUSINESS_DAYS, extraHolidays)
      : nextBusinessDayOnOrAfter(quarterlySuperDue(p.payday), extraHolidays),
  };
}

// ──────────────────────── Individual income tax ────────────────────────

export interface IncomeTaxResult {
  incomeTaxCents: Cents;
  medicareLevyCents: Cents;
  totalCents: Cents;
}

/**
 * Resident individual tax on a full year's taxable income: the brackets plus
 * the 2% Medicare levy. Before offsets (e.g. LITO) and before the low-income
 * Medicare levy reduction, which depend on facts this engine is not given.
 */
export function residentIncomeTax(taxableIncomeCents: Cents, fy: FinancialYear): IncomeTaxResult {
  assertCents(taxableIncomeCents);
  if (taxableIncomeCents <= 0) return { incomeTaxCents: 0, medicareLevyCents: 0, totalCents: 0 };
  const table = TAX_TABLES[fy];
  // Tax is computed on whole dollars of taxable income, as the ATO does.
  const income = Math.floor(taxableIncomeCents / 100) * 100;
  let tax = 0;
  const brackets = table.residentBrackets;
  for (let i = 0; i < brackets.length; i++) {
    const lo = brackets[i]!.overCents;
    const hi = brackets[i + 1]?.overCents ?? Number.MAX_SAFE_INTEGER;
    if (income > lo) tax += applyBps(Math.min(income, hi) - lo, brackets[i]!.rateBps);
  }
  const medicare = applyBps(income, table.medicareLevyBps);
  return { incomeTaxCents: tax, medicareLevyCents: medicare, totalCents: tax + medicare };
}

// ─────────────────────── Deterministic classification ───────────────────────

export interface Classified {
  gstTreatment: GstTreatment;
  category: Category;
  source: "client" | "rule" | "ai";
  confidence: number;
  reason: string;
}

const RULES: ReadonlyArray<{ re: RegExp; treatment: GstTreatment; reason: string }> = [
  { re: /\b(wages?|salar(y|ies)|superannuation contribution)\b/i, treatment: "out_of_scope", reason: "wages and super are not supplies" },
  { re: /\b(asic (annual review |lodg[e]?ment )?fee|council rates|stamp duty|land tax|payroll tax|fines?|penalt(y|ies))\b/i, treatment: "out_of_scope", reason: "government tax, fee or penalty with no GST" },
  { re: /\b(interest (charged|received|paid|income|expense)|loan interest|term deposit interest)\b/i, treatment: "input_taxed", reason: "interest is a financial supply (input taxed)" },
];

/**
 * Resolves each line's treatment without AI where possible:
 *  1. the client said so;
 *  2. the document's stated GST equals 1/11 (or 1/10) of every line, so all lines are taxable;
 *  3. a conservative keyword rule.
 * Returns null for lines still unknown (the AI tier handles those).
 */
export function classifyDeterministic(tx: TransactionInput): Array<Classified | null> {
  const allTaxableGst = (method: RoundingMethod) =>
    sumCents(computeGst(tx.lines.map((l) => ({ amountCents: l.amountCents, taxable: true })), tx.amountsIncludeGst, method).map((a) => a.gstCents));
  // The GST the document states: the client's figure, else the amount shown on the tax invoice.
  const stated = tx.statedGstCents ?? tx.taxInvoice?.gstShownCents;
  const statedMeansAllTaxable =
    stated !== undefined && stated > 0 && (stated === allTaxableGst("invoice") || stated === allTaxableGst("supply"));
  const statedZero = stated === 0;

  return tx.lines.map((l) => {
    if (l.gstTreatment) return { gstTreatment: l.gstTreatment, category: l.category, source: "client", confidence: 1, reason: "given by client" };
    if (statedMeansAllTaxable) {
      return { gstTreatment: "taxable", category: l.category, source: "rule", confidence: 1, reason: "stated GST is exactly 1/11 of the lines" };
    }
    const text = `${l.description} ${tx.description}`;
    for (const r of RULES) {
      if (r.re.test(text)) return { gstTreatment: r.treatment, category: l.category, source: "rule", confidence: 0.95, reason: r.reason };
    }
    if (statedZero && tx.kind === "purchase" && tx.counterparty.abn === undefined) {
      // A supplier with no ABN cannot be GST-registered, so nothing it charges carries GST.
      return { gstTreatment: "out_of_scope", category: l.category, source: "rule", confidence: 0.9, reason: "supplier has no ABN, so cannot charge GST" };
    }
    return null;
  });
}

// ───────────────────────── Whole-transaction evaluation ─────────────────────────

export interface BasContribution {
  g1: Cents; g2: Cents; g3: Cents; g4: Cents; g10: Cents; g11: Cents;
  /** GST on sales */
  gst1a: Cents;
  /** GST credits on purchases */
  gst1b: Cents;
  /** Total salary, wages and other payments (PAYG section). */
  w1: Cents;
  /** Amounts withheld from W1 payments. */
  w2: Cents;
  /** Amounts withheld where no ABN was quoted. */
  w4: Cents;
}

export const ZERO_BAS: BasContribution = { g1: 0, g2: 0, g3: 0, g4: 0, g10: 0, g11: 0, gst1a: 0, gst1b: 0, w1: 0, w2: 0, w4: 0 };

export interface EvaluatedLine extends LineAmounts {
  index: number;
  gstTreatment: GstTreatment;
  category: Category;
  creditClaimableCents: Cents;
  /** Part of the line's cost that is not a GST credit: goes to the expense/asset account. */
  costCents: Cents;
}

export interface Evaluation {
  fy: FinancialYear;
  sign: 1 | -1;
  lines: EvaluatedLine[];
  totals: { inclCents: Cents; gstCents: Cents; exclCents: Cents; creditClaimableCents: Cents };
  bas: BasContribution;
  invoice: InvoiceCheck | null;
  withholding: Withholding;
  superResult: SuperResult | null;
  findings: Finding[];
}

export interface TenantProfile {
  gstRegistered: boolean;
  roundingMethod: RoundingMethod;
  aggregatedTurnoverCents: Cents;
  stateHolidays: ReadonlySet<string>;
  /** The employer's FBT election for meal entertainment: actual (per transaction) or the 50/50 split method. */
  mealEntertainmentMethod: MealEntertainmentMethod;
}

export type MealEntertainmentMethod = "actual" | "fifty_fifty";

const isEntertainment = (category: string) => category === "entertainment" || category === "meal_entertainment";
/** Under the 50/50 split method, meal entertainment gets half its credit regardless of fbtApplies. */
const usesFiftyFifty = (category: string, tenant: TenantProfile) => category === "meal_entertainment" && tenant.mealEntertainmentMethod === "fifty_fifty";

/**
 * Evaluates one transaction given a GST treatment for every line.
 * `today` is passed in (not read from the clock) so the result is reproducible.
 */
export function evaluateTransaction(
  tx: TransactionInput,
  classified: ReadonlyArray<Classified>,
  tenant: TenantProfile,
  today: string,
): Evaluation {
  const table = tableFor(tx.date);
  const fy = table.fy;
  const sign: 1 | -1 = tx.adjustment ? -1 : 1;
  const findings: Finding[] = [];

  if (tx.date > today) findings.push({ code: "FUTURE_DATED", severity: "warning", message: `dated ${tx.date}, after today (${today})` });
  if (tx.paidDate && tx.paidDate < tx.date) findings.push({ code: "PREPAID", severity: "info", message: "paid before the invoice date; on accruals GST is attributed at the earlier of the two" });
  const abnFinding = validateAbn(tx.counterparty.abn);
  if (abnFinding) findings.push(abnFinding);

  // ── Payroll ──
  if (tx.kind === "payroll") {
    const p = tx.payroll!;
    const sup = superGuarantee(p, tenant.stateHolidays);
    if (p.withheldCents > p.grossCents) findings.push({ code: "WITHHOLDING_EXCEEDS_GROSS", severity: "error", message: "PAYG withheld exceeds gross pay" });
    if (p.oteCents > p.grossCents) findings.push({ code: "OTE_EXCEEDS_GROSS", severity: "warning", message: "ordinary time earnings exceed gross pay" });
    if (sup.oteSubjectCents < p.oteCents) {
      findings.push({ code: "MAX_CONTRIBUTION_BASE_REACHED", severity: "info", message: `only ${sup.oteSubjectCents} of ${p.oteCents} cents OTE is under the maximum contribution base` });
    }
    findings.push({ code: sup.regime === "payday" ? "PAYDAY_SUPER_DUE" : "SUPER_DUE", severity: "info", message: `super guarantee of ${sup.sgCents} cents must reach the fund by ${sup.dueDate}` });
    return {
      fy, sign, lines: [],
      totals: { inclCents: p.grossCents, gstCents: 0, exclCents: p.grossCents, creditClaimableCents: 0 },
      // W1/W2 sit in the PAYG section; wages never enter the G labels.
      bas: { ...ZERO_BAS, w1: sign * p.grossCents, w2: sign * p.withheldCents },
      invoice: null,
      withholding: { required: false, amountCents: 0, reason: "payroll" },
      superResult: sup,
      findings,
    };
  }

  if (classified.length !== tx.lines.length) throw new Error("every line needs a classification before evaluation");

  // ── GST per line ──
  const gstLines = computeGst(
    tx.lines.map((l, i) => ({ amountCents: l.amountCents, taxable: tenant.gstRegistered || tx.kind === "purchase" ? classified[i]!.gstTreatment === "taxable" : false })),
    tx.amountsIncludeGst,
    tenant.roundingMethod,
  );
  // An unregistered business charges no GST on its sales.
  if (tx.kind === "sale" && !tenant.gstRegistered && classified.some((c) => c.gstTreatment === "taxable")) {
    findings.push({ code: "NOT_REGISTERED_NO_GST", severity: "warning", message: "tenant is not registered for GST, so taxable sales carry no GST" });
  }

  const totalIncl = sumCents(gstLines.map((l) => l.inclCents));
  const totalGst = sumCents(gstLines.map((l) => l.gstCents));
  const totalExcl = sumCents(gstLines.map((l) => l.exclCents));
  const hasTaxable = classified.some((c) => c.gstTreatment === "taxable");

  // ── Stated GST vs computed ──
  if (tx.statedGstCents !== undefined && tx.statedGstCents !== totalGst) {
    const taxableFlags = tx.lines.map((_, i) => ({ amountCents: tx.lines[i]!.amountCents, taxable: classified[i]!.gstTreatment === "taxable" }));
    const other = sumCents(computeGst(taxableFlags, tx.amountsIncludeGst, tenant.roundingMethod === "invoice" ? "supply" : "invoice").map((l) => l.gstCents));
    if (tx.statedGstCents === other) {
      findings.push({ code: "GST_ROUNDING_METHOD_DIFFERS", severity: "info", message: "stated GST matches the other ATO rounding method; both are acceptable" });
    } else {
      findings.push({ code: "GST_MISMATCH", severity: "error", message: `stated GST ${tx.statedGstCents} cents, computed ${totalGst} cents` });
    }
  }

  // ── Purchases: tax invoice, credits, withholding ──
  let invoice: InvoiceCheck | null = null;
  let withholding: Withholding = { required: false, amountCents: 0, reason: "not a payment to a supplier" };
  if (tx.kind === "purchase") {
    invoice = checkTaxInvoice(tx.taxInvoice, totalIncl, hasTaxable, table);
    if (!invoice.compliant && hasTaxable) {
      findings.push({ code: "TAX_INVOICE_INCOMPLETE", severity: "warning", message: `GST credit held until a valid tax invoice is held; missing: ${invoice.missing.join("; ")}` });
    }
    withholding = noAbnWithholding(tx, totalIncl, totalExcl, table);
    if (withholding.required) {
      findings.push({ code: "NO_ABN_WITHHOLDING", severity: "error", message: `withhold ${withholding.amountCents} cents (47%): ${withholding.reason}` });
    }
  }

  const lines: EvaluatedLine[] = gstLines.map((a, i) => {
    const c = classified[i]!;
    const businessUse = tx.lines[i]!.businessUsePercent;
    let credit = 0;
    if (tx.kind === "purchase" && tenant.gstRegistered && c.gstTreatment === "taxable" && (invoice?.compliant ?? true)) {
      // A car's credit is capped at 1/11 of the car limit, then apportioned for business use.
      const creditable = c.category === "motor_vehicle" ? Math.min(a.gstCents, applyCarLimit(a.inclCents, 0, table).maxCreditCents) : a.gstCents;
      credit = divRoundHalfUp(creditable * businessUse, 100);
      if (usesFiftyFifty(c.category, tenant)) credit = divRoundHalfUp(credit, 2);
      else if (isEntertainment(c.category) && !tx.fbtApplies) credit = 0;
    }
    return { index: i, ...a, gstTreatment: c.gstTreatment, category: c.category, creditClaimableCents: credit, costCents: a.inclCents - credit };
  });

  // ── Entertainment / FBT and asset flags ──
  for (const l of lines) {
    if (tx.kind !== "purchase") continue;
    if (usesFiftyFifty(l.category, tenant)) {
      findings.push({
        code: "ENTERTAINMENT_50_50",
        severity: "info",
        message: `line ${l.index}: 50/50 split method: half the GST credit claimed and half the cost is the FBT taxable value${tx.fbtApplies ? "; fbtApplies is ignored under this method" : ""}`,
      });
    } else if (isEntertainment(l.category)) {
      findings.push(
        tx.fbtApplies
          ? { code: "FBT_REPORTABLE", severity: "info", message: `line ${l.index}: entertainment subject to FBT; GST credit claimable and the benefit goes in the FBT return` }
          : { code: "ENTERTAINMENT_NO_CREDIT", severity: "warning", message: `line ${l.index}: entertainment not subject to FBT is non-deductible and carries no GST credit` },
      );
    }
    if (l.category === "motor_vehicle") {
      const car = applyCarLimit(l.inclCents, l.creditClaimableCents, table);
      if (car.limitApplied) {
        findings.push({ code: "CAR_LIMIT_APPLIED", severity: "info", message: `line ${l.index}: cost exceeds the ${fy} car limit; depreciable cost capped at ${car.depreciableCostCents} cents, GST credit at ${car.maxCreditCents} cents` });
      }
    }
    if (l.category === "capital" || l.category === "motor_vehicle") {
      const costForTax = l.category === "motor_vehicle" ? applyCarLimit(l.inclCents, l.creditClaimableCents, table).depreciableCostCents : l.costCents;
      if (instantAssetWriteOffEligible(costForTax, tenant.aggregatedTurnoverCents, table)) {
        findings.push({ code: "INSTANT_ASSET_WRITE_OFF", severity: "info", message: `line ${l.index}: eligible for the instant asset write-off (cost under $20,000, turnover under $10M)` });
      }
    }
  }

  // ── BAS contribution ──
  const bas = { ...ZERO_BAS };
  if (tenant.gstRegistered) {
    for (const l of lines) {
      if (l.gstTreatment === "out_of_scope") continue;
      if (tx.kind === "sale") {
        bas.g1 += l.inclCents;
        if (l.gstTreatment === "export") bas.g2 += l.inclCents;
        if (l.gstTreatment === "gst_free") bas.g3 += l.inclCents;
        if (l.gstTreatment === "input_taxed") bas.g4 += l.inclCents;
        bas.gst1a += l.gstCents;
      } else {
        if (l.category === "capital" || l.category === "motor_vehicle") bas.g10 += l.inclCents;
        else bas.g11 += l.inclCents;
        bas.gst1b += l.creditClaimableCents;
      }
    }
  }
  // Withholding where no ABN was quoted is reported at W4 whether or not the tenant is GST-registered.
  if (withholding.required) bas.w4 += withholding.amountCents;
  for (const k of Object.keys(bas) as Array<keyof BasContribution>) bas[k] = sign * bas[k];

  return {
    fy,
    sign,
    lines,
    totals: { inclCents: totalIncl, gstCents: totalGst, exclCents: totalExcl, creditClaimableCents: sumCents(lines.map((l) => l.creditClaimableCents)) },
    bas,
    invoice,
    withholding,
    superResult: null,
    findings,
  };
}

export { financialYearOf };
