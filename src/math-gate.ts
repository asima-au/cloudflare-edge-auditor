// Deterministic arithmetic gate. The figures printed on a document (subtotal,
// GST, total), whoever or whatever extracted them, are checked against each
// other and against the lines before anything is auto-approved. A model never
// does this arithmetic; every check is integer cents with a fixed tolerance.
//
// Any failure is an "error" finding, which sends the transaction to the
// needs-review queue with the exact discrepancy in `detail`.

import { formatCents, type Cents } from "./money";
import type { TransactionInput } from "./schemas";

/** subtotal + GST may differ from the total by this much (rounding on the document). */
export const TOTAL_TOLERANCE_CENTS = 2;
/** GST may differ from 10% of the subtotal by this much on a fully taxable document. */
export const GST_RATE_TOLERANCE_CENTS = 5;

export interface Discrepancy {
  /** Which check failed. */
  check: "subtotal_plus_gst_equals_total" | "lines_equal_total" | "gst_is_10_percent" | "gst_at_most_1_11th";
  expectedCents: Cents;
  actualCents: Cents;
  /** actual − expected. */
  differenceCents: Cents;
  toleranceCents: Cents;
}

export interface GateFinding {
  code: "DOC_TOTAL_MISMATCH" | "DOC_LINES_TOTAL_MISMATCH" | "DOC_GST_RATE_MISMATCH" | "DOC_GST_EXCEEDS_MAXIMUM";
  severity: "error";
  message: string;
  detail: Discrepancy;
}

/** The GST the document states: the client's figure, else the amount shown on the tax invoice. */
export function statedGst(tx: TransactionInput): Cents | undefined {
  return tx.statedGstCents ?? tx.taxInvoice?.gstShownCents;
}

/**
 * The document's GST-exclusive subtotal: printed, else derived from the printed total,
 * else from the lines. Undefined when there is no stated GST to derive it with.
 */
export function documentSubtotal(tx: TransactionInput, linesInclCents: Cents, linesSumCents: Cents): Cents | undefined {
  if (tx.statedSubtotalCents !== undefined) return tx.statedSubtotalCents;
  const gst = statedGst(tx);
  if (gst === undefined) return undefined;
  if (tx.statedTotalCents !== undefined) return tx.statedTotalCents - gst;
  return tx.amountsIncludeGst ? linesInclCents - gst : linesSumCents;
}

/**
 * Every line is marked taxable on the document itself (a printed GST code, or the client said so).
 * A model's classification does not count: this is about what the document shows.
 */
export function documentIsFullyTaxable(tx: TransactionInput): boolean {
  return tx.lines.length > 0 && tx.lines.every((l) => l.printedTaxable === true || l.gstTreatment === "taxable");
}

const money = (c: Cents) => `${c < 0 ? "-" : ""}$${formatCents(Math.abs(c))}`;

/**
 * @param linesInclCents the engine's GST-inclusive total of the lines.
 */
export function checkDocumentMath(tx: TransactionInput, linesInclCents: Cents): GateFinding[] {
  if (tx.kind === "payroll") return [];
  const out: GateFinding[] = [];
  const gst = statedGst(tx);
  const linesSum = tx.lines.reduce((a, l) => a + l.amountCents, 0);
  const finding = (code: GateFinding["code"], detail: Discrepancy, message: string): GateFinding => ({ code, severity: "error", message, detail });

  // 1. subtotal + GST = total, all three as printed.
  if (tx.statedSubtotalCents !== undefined && gst !== undefined && tx.statedTotalCents !== undefined) {
    const expected = tx.statedSubtotalCents + gst;
    const diff = tx.statedTotalCents - expected;
    if (Math.abs(diff) > TOTAL_TOLERANCE_CENTS) {
      out.push(
        finding(
          "DOC_TOTAL_MISMATCH",
          { check: "subtotal_plus_gst_equals_total", expectedCents: expected, actualCents: tx.statedTotalCents, differenceCents: diff, toleranceCents: TOTAL_TOLERANCE_CENTS },
          `subtotal ${money(tx.statedSubtotalCents)} + GST ${money(gst)} = ${money(expected)}, but the document total is ${money(tx.statedTotalCents)} (out by ${money(diff)})`,
        ),
      );
    }
  }

  // 2. The lines add up to the printed total (a dropped or misread line shows here).
  if (tx.statedTotalCents !== undefined) {
    const diff = linesInclCents - tx.statedTotalCents;
    if (Math.abs(diff) > TOTAL_TOLERANCE_CENTS) {
      out.push(
        finding(
          "DOC_LINES_TOTAL_MISMATCH",
          { check: "lines_equal_total", expectedCents: tx.statedTotalCents, actualCents: linesInclCents, differenceCents: diff, toleranceCents: TOTAL_TOLERANCE_CENTS },
          `the ${tx.lines.length} line(s) come to ${money(linesInclCents)} including GST, but the document total is ${money(tx.statedTotalCents)} (${diff < 0 ? "short" : "over"} by ${money(Math.abs(diff))}); a line may be missing or misread`,
        ),
      );
    }
  }

  if (gst === undefined || gst === 0) return out;
  const subtotal = documentSubtotal(tx, linesInclCents, linesSum);

  // 3. GST can never exceed 1/11 of a GST-inclusive total.
  const docIncl = tx.statedTotalCents ?? (subtotal !== undefined ? subtotal + gst : linesInclCents);
  // 11 × GST − total > 11 × tolerance, in whole cents (no division, no floats).
  if (11 * gst - docIncl > 11 * GST_RATE_TOLERANCE_CENTS) {
    const max = Math.floor(docIncl / 11);
    out.push(
      finding(
        "DOC_GST_EXCEEDS_MAXIMUM",
        { check: "gst_at_most_1_11th", expectedCents: max, actualCents: gst, differenceCents: gst - max, toleranceCents: GST_RATE_TOLERANCE_CENTS },
        `GST ${money(gst)} is more than 1/11 of the ${money(docIncl)} total (at most ${money(max)}); the GST figure is wrong`,
      ),
    );
    return out;
  }

  // 4. On a document whose every line is marked taxable, GST is 10% of the subtotal.
  if (subtotal !== undefined && documentIsFullyTaxable(tx)) {
    // |10 × GST − subtotal| > 10 × tolerance, again in whole cents.
    if (Math.abs(10 * gst - subtotal) > 10 * GST_RATE_TOLERANCE_CENTS) {
      const expected = Math.round(subtotal / 10);
      out.push(
        finding(
          "DOC_GST_RATE_MISMATCH",
          { check: "gst_is_10_percent", expectedCents: expected, actualCents: gst, differenceCents: gst - expected, toleranceCents: GST_RATE_TOLERANCE_CENTS },
          `every line is marked taxable, so GST should be 10% of the ${money(subtotal)} subtotal (${money(expected)}), but the document shows ${money(gst)} (out by ${money(gst - expected)})`,
        ),
      );
    }
  }
  return out;
}

/**
 * A mixed supply: the document charges some GST, but not 10% of its subtotal, and its lines are not
 * all marked taxable. Some lines are GST-free (basic food on a supermarket docket, say), so 1/11 of the
 * total would overstate the credit.
 */
export function isMixedSupply(tx: TransactionInput, linesInclCents: Cents): boolean {
  const gst = statedGst(tx);
  if (gst === undefined || gst === 0 || tx.kind === "payroll") return false;
  if (documentIsFullyTaxable(tx)) return false;
  const subtotal = documentSubtotal(tx, linesInclCents, tx.lines.reduce((a, l) => a + l.amountCents, 0));
  if (subtotal === undefined) return false;
  return Math.abs(10 * gst - subtotal) > 10 * GST_RATE_TOLERANCE_CENTS;
}
