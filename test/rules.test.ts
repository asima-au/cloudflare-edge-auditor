import { describe, expect, it } from "vitest";
import { formatAbn, isValidAbn } from "../src/abn";
import { applyBps, divRoundHalfUp, MoneyError, parseDollars, wholeDollars } from "../src/money";
import {
  addBusinessDays,
  applyCarLimit,
  basDueDate,
  basObligations,
  checkTaxInvoice,
  classifyDeterministic,
  computeGst,
  evaluateTransaction,
  gstRegistrationRequired,
  instantAssetWriteOffEligible,
  invoiceRequirement,
  noAbnWithholding,
  residentIncomeTax,
  superGuarantee,
  type Classified,
  type TenantProfile,
} from "../src/rules-engine";
import { transactionSchema } from "../src/schemas";
import { TAX_TABLES, financialYearOf } from "../src/tax-tables";
import { buildJournal, assertBalanced, UnbalancedJournalError } from "../src/ledger";
import { purchase, VALID_ABN } from "./helpers";

const T27 = TAX_TABLES["2026-27"];
const TENANT: TenantProfile = { gstRegistered: true, roundingMethod: "invoice", aggregatedTurnoverCents: 50_000_000, stateHolidays: new Set(), mealEntertainmentMethod: "actual" };
const client = (t: Classified["gstTreatment"], category: Classified["category"] = "general"): Classified => ({ gstTreatment: t, category, source: "client", confidence: 1, reason: "" });

describe("money", () => {
  it("rounds halves away from zero, exactly", () => {
    expect(divRoundHalfUp(1100, 11)).toBe(100);
    expect(divRoundHalfUp(1105, 11)).toBe(100); // 100.45
    expect(divRoundHalfUp(1106, 11)).toBe(101); // 100.545
    expect(divRoundHalfUp(55, 10)).toBe(6);
    expect(divRoundHalfUp(-55, 10)).toBe(-6);
    expect(divRoundHalfUp(Number.MAX_SAFE_INTEGER, 1)).toBe(Number.MAX_SAFE_INTEGER);
  });
  it("applies basis points without float drift", () => {
    expect(applyBps(10_001, 4_700)).toBe(4_700); // 4700.47
    expect(applyBps(1, 5_000)).toBe(1); // 0.5 → 1
    expect(applyBps(Number.MAX_SAFE_INTEGER, 1_000)).toBe(900_719_925_474_099);
  });
  it("rejects non-integer cents and parses dollar strings", () => {
    expect(() => divRoundHalfUp(1.5, 2)).toThrow(MoneyError);
    expect(parseDollars("1,234.5")).toBe(123_450);
    expect(parseDollars("-0.07")).toBe(-7);
    expect(() => parseDollars("1.234")).toThrow(MoneyError);
    expect(wholeDollars(123_499)).toBe(1_234);
    expect(wholeDollars(-199)).toBe(-1);
  });
});

describe("ABN checksum", () => {
  it.each([VALID_ABN, "51 824 753 556", "53-004-085-616"])("accepts %s", (a) => expect(isValidAbn(a)).toBe(true));
  it.each(["51824753557", "12345678901", "0182475355", "", "abcdefghijk", "01824753556"])("rejects %s", (a) => expect(isValidAbn(a)).toBe(false));
  it("formats", () => expect(formatAbn(VALID_ABN)).toBe("51 824 753 556"));
});

describe("financial years", () => {
  it("maps dates to financial years", () => {
    expect(financialYearOf("2026-06-30")).toBe("2025-26");
    expect(financialYearOf("2026-07-01")).toBe("2026-27");
    expect(() => financialYearOf("2024-07-01")).toThrow(RangeError);
  });
});

describe("GST registration and BAS obligations", () => {
  it("uses $75k standard, $150k NFP and $0 for taxi/ride-sourcing", () => {
    expect(gstRegistrationRequired("standard", 7_499_999, 0, "2026-27")).toBe(false);
    expect(gstRegistrationRequired("standard", 7_500_000, 0, "2026-27")).toBe(true);
    expect(gstRegistrationRequired("standard", 0, 7_500_000, "2026-27")).toBe(true);
    expect(gstRegistrationRequired("nfp", 14_999_999, 0, "2026-27")).toBe(false);
    expect(gstRegistrationRequired("nfp", 15_000_000, 0, "2026-27")).toBe(true);
    expect(gstRegistrationRequired("taxi_rideshare", 0, 0, "2026-27")).toBe(true);
  });
  it("requires monthly at $20M and accruals at $10M", () => {
    expect(basObligations(1_999_999_999, "2026-27")).toEqual({ frequency: "quarterly", cashBasisAllowed: false, simplerBasEligible: false });
    expect(basObligations(2_000_000_000, "2026-27").frequency).toBe("monthly");
    expect(basObligations(999_999_999, "2026-27")).toEqual({ frequency: "quarterly", cashBasisAllowed: true, simplerBasEligible: true });
    expect(basObligations(1_000_000_000, "2026-27").cashBasisAllowed).toBe(false);
  });
  it("computes BAS due dates, rolling weekends and holidays forward", () => {
    expect(basDueDate("2026-09-30", "quarterly", false)).toBe("2026-10-28");
    expect(basDueDate("2026-12-31", "quarterly", false)).toBe("2027-03-01"); // 28 Feb 2027 is a Sunday
    expect(basDueDate("2027-03-31", "quarterly", false)).toBe("2027-04-28");
    expect(basDueDate("2027-06-30", "quarterly", false)).toBe("2027-07-28");
    expect(basDueDate("2026-09-30", "quarterly", true)).toBe("2026-11-25");
    expect(basDueDate("2027-03-31", "quarterly", true)).toBe("2027-05-26");
    expect(basDueDate("2027-06-30", "quarterly", true)).toBe("2027-08-25");
    expect(basDueDate("2026-10-31", "monthly", false)).toBe("2026-11-23"); // 21 Nov 2026 is a Saturday
    expect(() => basDueDate("2026-10-31", "quarterly", false)).toThrow(RangeError);
    expect(() => basDueDate("2026-10-30", "monthly", false)).toThrow(RangeError);
  });
});

describe("GST calculation", () => {
  const three = [105, 105, 105].map((amountCents) => ({ amountCents, taxable: true }));
  it("supply-level rounds each line", () => {
    expect(computeGst(three, true, "supply").map((l) => l.gstCents)).toEqual([10, 10, 10]);
  });
  it("invoice-level rounds the total once and keeps lines summing to it", () => {
    const lines = computeGst(three, true, "invoice");
    expect(lines.reduce((s, l) => s + l.gstCents, 0)).toBe(29); // 315/11 = 28.64
    for (const l of lines) expect(l.inclCents - l.gstCents).toBe(l.exclCents);
  });
  it("handles GST-exclusive prices and non-taxable lines", () => {
    const [a, b] = computeGst([{ amountCents: 1_005, taxable: true }, { amountCents: 500, taxable: false }], false, "invoice");
    expect(a).toEqual({ inclCents: 1_106, gstCents: 101, exclCents: 1_005 }); // 100.5 → 101
    expect(b).toEqual({ inclCents: 500, gstCents: 0, exclCents: 500 });
  });
});

describe("tax invoices", () => {
  it("applies the $82.50 and $1,000 thresholds", () => {
    expect(invoiceRequirement(8_250, T27)).toBe("receipt");
    expect(invoiceRequirement(8_251, T27)).toBe("tax_invoice");
    expect(invoiceRequirement(99_999, T27)).toBe("tax_invoice");
    expect(invoiceRequirement(100_000, T27)).toBe("tax_invoice_with_buyer");
  });
  it("lists each missing element", () => {
    const c = checkTaxInvoice(
      { labelledTaxInvoice: false, sellerName: "X", sellerAbn: "51824753557", itemsDescribed: true, taxableExtentShown: true },
      150_000,
      true,
      T27,
    );
    expect(c.compliant).toBe(false);
    expect(c.missing).toEqual([
      "document is not identified as a tax invoice",
      "seller's ABN (fails checksum)",
      "date of issue",
      "GST amount payable",
      "buyer's identity or ABN (required at $1,000 or more)",
    ]);
  });
  it("accepts a buyer ABN instead of a name at $1,000+", () => {
    const inv = purchase().taxInvoice!;
    expect(checkTaxInvoice({ ...inv, buyerName: undefined, buyerAbn: VALID_ABN }, 110_000, true, T27).compliant).toBe(true);
  });
});

describe("no-ABN withholding", () => {
  const cp = (abn?: string, statementBySupplier = false) => ({ kind: "purchase" as const, counterparty: { name: "Bob", abn, statementBySupplier } });
  it("withholds 47% above $75 excluding GST when no valid ABN is quoted", () => {
    expect(noAbnWithholding(cp(), 7_501, 7_501, T27)).toMatchObject({ required: true, amountCents: 3_525 });
    expect(noAbnWithholding(cp("51824753557"), 20_000, 20_000, T27)).toMatchObject({ required: true, amountCents: 9_400 });
  });
  it("does not withhold at $75 or less, with a valid ABN, or with a supplier statement", () => {
    expect(noAbnWithholding(cp(), 7_500, 7_500, T27).required).toBe(false);
    expect(noAbnWithholding(cp(VALID_ABN), 20_000, 20_000, T27).required).toBe(false);
    expect(noAbnWithholding(cp(undefined, true), 20_000, 20_000, T27).required).toBe(false);
  });
});

describe("cars and depreciation", () => {
  it("caps the car GST credit and cost at the 2026-27 car limit ($69,883)", () => {
    const r = applyCarLimit(8_000_000, 635_300, T27);
    expect(r).toEqual({ maxCreditCents: 635_300, depreciableCostCents: 6_988_300 - 635_300, limitApplied: true });
  });
  it("instant asset write-off: under $20,000 and turnover under $10M", () => {
    expect(instantAssetWriteOffEligible(1_999_999, 999_999_999, T27)).toBe(true);
    expect(instantAssetWriteOffEligible(2_000_000, 999_999_999, T27)).toBe(false);
    expect(instantAssetWriteOffEligible(1_000_000, 1_000_000_000, T27)).toBe(false);
  });
});

describe("super guarantee and Payday Super", () => {
  it("is due 7 business days after payday, skipping weekends and holidays", () => {
    expect(addBusinessDays("2026-12-23", 7)).toBe("2027-01-06");
    const r = superGuarantee({ employeeId: "e1", payday: "2026-12-23", grossCents: 500_000, withheldCents: 100_000, oteCents: 500_000, priorOteInPeriodCents: 0 });
    expect(r).toEqual({ sgCents: 60_000, oteSubjectCents: 500_000, dueDate: "2027-01-06", regime: "payday" });
  });
  it("stops at the $270,830 annual maximum contribution base", () => {
    const r = superGuarantee({ employeeId: "e1", payday: "2027-05-14", grossCents: 200_000, withheldCents: 0, oteCents: 200_000, priorOteInPeriodCents: 27_000_000 });
    expect(r.oteSubjectCents).toBe(83_000);
    expect(r.sgCents).toBe(9_960);
  });
  it("uses quarterly rules and the $62,500 quarterly base before 1 July 2026", () => {
    const r = superGuarantee({ employeeId: "e1", payday: "2026-05-15", grossCents: 100_000, withheldCents: 0, oteCents: 100_000, priorOteInPeriodCents: 6_200_000 });
    expect(r).toMatchObject({ regime: "quarterly", dueDate: "2026-07-28", oteSubjectCents: 50_000, sgCents: 6_000 });
  });
});

describe("resident income tax", () => {
  it("2026-27 brackets (15% band) plus 2% Medicare", () => {
    expect(residentIncomeTax(10_000_000, "2026-27")).toEqual({ incomeTaxCents: 2_052_000, medicareLevyCents: 200_000, totalCents: 2_252_000 });
    expect(residentIncomeTax(10_000_000, "2025-26").incomeTaxCents).toBe(2_078_800);
    expect(residentIncomeTax(1_820_000, "2026-27").totalCents).toBe(36_400); // no income tax, Medicare only (before low-income reduction)
    // $250,000: 4,020 + 27,000 + 20,350 + 27,000 = 78,370
    expect(residentIncomeTax(25_000_000, "2026-27").incomeTaxCents).toBe(7_837_000);
    expect(residentIncomeTax(0, "2026-27").totalCents).toBe(0);
  });
});

describe("deterministic classification", () => {
  it("trusts client treatments and infers all-taxable from stated GST", () => {
    const tx = transactionSchema.parse({ ...purchase(), statedGstCents: 10_000, lines: [{ description: "paper", amountCents: 110_000 }] });
    expect(classifyDeterministic(tx)[0]).toMatchObject({ gstTreatment: "taxable", source: "rule", confidence: 1 });
  });
  it("uses conservative keyword rules and leaves the rest to the AI tier", () => {
    const tx = transactionSchema.parse({ ...purchase(), lines: [{ description: "ASIC annual review fee", amountCents: 32_100 }, { description: "consulting", amountCents: 50_000 }] });
    const c = classifyDeterministic(tx);
    expect(c[0]).toMatchObject({ gstTreatment: "out_of_scope", source: "rule" });
    expect(c[1]).toBeNull();
  });
});

describe("evaluateTransaction + journal", () => {
  it("a compliant purchase claims its credit, feeds G11/1B and balances", () => {
    const tx = transactionSchema.parse(purchase());
    const ev = evaluateTransaction(tx, [client("taxable")], TENANT, "2026-09-01");
    expect(ev.totals).toEqual({ inclCents: 110_000, gstCents: 10_000, exclCents: 100_000, creditClaimableCents: 10_000 });
    expect(ev.bas).toMatchObject({ g11: 110_000, gst1b: 10_000, g1: 0 });
    expect(ev.findings).toEqual([]);
    const j = buildJournal(tx, ev);
    expect(() => assertBalanced(j)).not.toThrow();
  });

  it("holds the credit when the tax invoice is incomplete", () => {
    const tx = transactionSchema.parse(purchase({ taxInvoice: undefined }));
    const ev = evaluateTransaction(tx, [client("taxable")], TENANT, "2026-09-01");
    expect(ev.totals.creditClaimableCents).toBe(0);
    expect(ev.bas.gst1b).toBe(0);
    expect(ev.findings.map((f) => f.code)).toContain("TAX_INVOICE_INCOMPLETE");
  });

  it("denies the credit on entertainment unless FBT applies", () => {
    const base = purchase({ lines: [{ description: "client dinner", amountCents: 55_000, gstTreatment: "taxable", category: "entertainment", businessUsePercent: 100 }] });
    const noFbt = evaluateTransaction(transactionSchema.parse(base), [client("taxable", "entertainment")], TENANT, "2026-09-01");
    expect(noFbt.totals.creditClaimableCents).toBe(0);
    expect(noFbt.findings.map((f) => f.code)).toContain("ENTERTAINMENT_NO_CREDIT");
    const fbt = evaluateTransaction(transactionSchema.parse({ ...base, fbtApplies: true }), [client("taxable", "entertainment")], TENANT, "2026-09-01");
    expect(fbt.totals.creditClaimableCents).toBe(5_000);
    expect(fbt.findings.map((f) => f.code)).toContain("FBT_REPORTABLE");
  });

  it("applies the 50/50 split method to meal entertainment only", () => {
    const fifty: TenantProfile = { ...TENANT, mealEntertainmentMethod: "fifty_fifty" };
    const line = (category: string, businessUsePercent = 100) =>
      purchase({ lines: [{ description: "client dinner", amountCents: 55_000, gstTreatment: "taxable", category, businessUsePercent }] });

    // Meal entertainment under 50/50: half the $50 credit, whether or not FBT is flagged.
    for (const fbtApplies of [false, true]) {
      const ev = evaluateTransaction(transactionSchema.parse({ ...line("meal_entertainment"), fbtApplies }), [client("taxable", "meal_entertainment")], fifty, "2026-09-01");
      expect(ev.totals.creditClaimableCents).toBe(2_500);
      expect(ev.bas.gst1b).toBe(2_500);
      expect(ev.findings.map((f) => f.code)).toContain("ENTERTAINMENT_50_50");
    }
    // Odd cents round half up: $33.33 credit becomes $16.67.
    const odd = evaluateTransaction(transactionSchema.parse(purchase({ lines: [{ description: "lunch", amountCents: 36_663, gstTreatment: "taxable", category: "meal_entertainment" }] })), [client("taxable", "meal_entertainment")], fifty, "2026-09-01");
    expect(odd.totals.creditClaimableCents).toBe(1_667);

    // Business use is applied first, then the halving: 80% of $50 = $40, half = $20.
    const part = evaluateTransaction(transactionSchema.parse(line("meal_entertainment", 80)), [client("taxable", "meal_entertainment")], fifty, "2026-09-01");
    expect(part.totals.creditClaimableCents).toBe(2_000);

    // Recreational entertainment is outside the 50/50 method: no FBT, no credit.
    const rec = evaluateTransaction(transactionSchema.parse(line("entertainment")), [client("taxable", "entertainment")], fifty, "2026-09-01");
    expect(rec.totals.creditClaimableCents).toBe(0);
    expect(rec.findings.map((f) => f.code)).toContain("ENTERTAINMENT_NO_CREDIT");

    // Meal entertainment under the actual method follows fbtApplies, like other entertainment.
    const actual = evaluateTransaction(transactionSchema.parse(line("meal_entertainment")), [client("taxable", "meal_entertainment")], TENANT, "2026-09-01");
    expect(actual.totals.creditClaimableCents).toBe(0);
    const actualFbt = evaluateTransaction(transactionSchema.parse({ ...line("meal_entertainment"), fbtApplies: true }), [client("taxable", "meal_entertainment")], TENANT, "2026-09-01");
    expect(actualFbt.totals.creditClaimableCents).toBe(5_000);
  });

  it("caps a car's credit at 1/11 of the car limit, then apportions business use", () => {
    const tx = transactionSchema.parse(purchase({ lines: [{ description: "sedan", amountCents: 8_800_000, gstTreatment: "taxable", category: "motor_vehicle", businessUsePercent: 80 }] }));
    const ev = evaluateTransaction(tx, [client("taxable", "motor_vehicle")], TENANT, "2026-09-01");
    expect(ev.lines[0]!.creditClaimableCents).toBe(508_240); // 635,300 × 80%
    expect(ev.bas.g10).toBe(8_800_000);
    expect(ev.findings.map((f) => f.code)).toContain("CAR_LIMIT_APPLIED");
    expect(() => assertBalanced(buildJournal(tx, ev))).not.toThrow();
  });

  it("withholds 47% from a supplier with no ABN, reports W4, and balances", () => {
    const tx = transactionSchema.parse(purchase({ counterparty: { name: "Cash Joe", statementBySupplier: false }, taxInvoice: undefined, lines: [{ description: "labour", amountCents: 20_000, gstTreatment: "out_of_scope" }] }));
    const ev = evaluateTransaction(tx, [client("out_of_scope")], TENANT, "2026-09-01");
    expect(ev.withholding).toMatchObject({ required: true, amountCents: 9_400 });
    expect(ev.bas.w4).toBe(9_400);
    const j = buildJournal(tx, ev);
    expect(j.find((l) => l.account.startsWith("2310"))?.creditCents).toBe(9_400);
    expect(j.find((l) => l.account.startsWith("1000"))?.creditCents).toBe(10_600);
  });

  it("sales feed G1/G2/G3/G4 and 1A", () => {
    const tx = transactionSchema.parse({
      ...purchase(), kind: "sale", taxInvoice: undefined,
      lines: [
        { description: "consulting", amountCents: 110_000 },
        { description: "export goods", amountCents: 50_000 },
        { description: "bread", amountCents: 1_000 },
        { description: "rent", amountCents: 30_000 },
      ],
    });
    const ev = evaluateTransaction(tx, [client("taxable"), client("export"), client("gst_free"), client("input_taxed")], TENANT, "2026-09-01");
    expect(ev.bas).toMatchObject({ g1: 191_000, g2: 50_000, g3: 1_000, g4: 30_000, gst1a: 10_000 });
    expect(() => assertBalanced(buildJournal(tx, ev))).not.toThrow();
  });

  it("an adjustment note reverses the BAS effect and the journal", () => {
    const tx = transactionSchema.parse(purchase({ adjustment: true }));
    const ev = evaluateTransaction(tx, [client("taxable")], TENANT, "2026-09-01");
    expect(ev.bas.g11).toBe(-110_000);
    expect(ev.bas.gst1b).toBe(-10_000);
    const j = buildJournal(tx, ev);
    expect(j.find((l) => l.account.startsWith("1210"))?.creditCents).toBe(10_000);
  });

  it("payroll reports W1/W2 only and accrues super", () => {
    const tx = transactionSchema.parse({
      idempotencyKey: "pay-0001", kind: "payroll", date: "2026-12-23", currency: "AUD", counterparty: { name: "Jane" },
      payroll: { employeeId: "e1", payday: "2026-12-23", grossCents: 500_000, withheldCents: 100_000, oteCents: 500_000 },
    });
    const ev = evaluateTransaction(tx, [], TENANT, "2026-12-24");
    expect(ev.bas).toMatchObject({ w1: 500_000, w2: 100_000, g1: 0, g11: 0 });
    const j = buildJournal(tx, ev);
    expect(j.find((l) => l.account.startsWith("2400"))?.creditCents).toBe(60_000);
  });

  it("flags a stated GST that matches neither rounding method", () => {
    const tx = transactionSchema.parse(purchase({ statedGstCents: 9_000 }));
    const ev = evaluateTransaction(tx, [client("taxable")], TENANT, "2026-09-01");
    expect(ev.findings.find((f) => f.code === "GST_MISMATCH")?.severity).toBe("error");
  });

  it("refuses an unbalanced journal", () => {
    expect(() => assertBalanced([{ account: "a", debitCents: 100, creditCents: 0, memo: "" }, { account: "b", debitCents: 0, creditCents: 99, memo: "" }])).toThrow(UnbalancedJournalError);
  });
});

describe("schema guards", () => {
  it("rejects payroll withholding above gross at the edge", () => {
    const r = transactionSchema.safeParse({
      idempotencyKey: "pay-0002", kind: "payroll", date: "2026-12-23", currency: "AUD", counterparty: { name: "Jane" },
      payroll: { employeeId: "e1", payday: "2026-12-23", grossCents: 100, withheldCents: 101, oteCents: 100 },
    });
    expect(r.success).toBe(false);
  });
  it("rejects float cents, fake dates and non-AUD", () => {
    expect(transactionSchema.safeParse({ ...purchase(), lines: [{ description: "x", amountCents: 1.5 }] }).success).toBe(false);
    expect(transactionSchema.safeParse({ ...purchase(), date: "2026-02-30" }).success).toBe(false);
    expect(transactionSchema.safeParse({ ...purchase(), currency: "USD" }).success).toBe(false);
  });
});
