// Statutory figures, versioned by Australian financial year (1 July – 30 June).
// Every amount is in cents. Each figure carries the source it was checked
// against; update the table (never the rules) when the law changes.

import type { Cents } from "./money";

export type FinancialYear = "2025-26" | "2026-27";

export interface Bracket {
  /** Taxable income above this (cents) is taxed at `rateBps`. */
  overCents: Cents;
  rateBps: number;
}

export interface TaxTable {
  fy: FinancialYear;
  gstRegistration: { standardCents: Cents; nonProfitCents: Cents; taxiRideSourcingCents: Cents };
  taxInvoice: {
    /** A purchase at or under this, GST-inclusive, needs only a receipt to claim a credit; above it, a tax invoice. */
    receiptOnlyUpToCents: Cents;
    /** At or above this, GST-inclusive, the invoice must also identify the buyer (name or ABN). */
    buyerIdentityFromCents: Cents;
  };
  noAbnWithholding: { rateBps: number; /** Withholding applies when the supply exceeds this, GST-exclusive. */ thresholdExclGstCents: Cents };
  bas: {
    /** GST turnover at or above this must report monthly. */
    monthlyFromCents: Cents;
    /** GST turnover below this may account on a cash basis and use Simpler BAS. */
    smallBusinessBelowCents: Cents;
  };
  carLimitCents: Cents;
  instantAssetWriteOff: { costBelowCents: Cents; aggregatedTurnoverBelowCents: Cents };
  superGuarantee: {
    rateBps: number;
    /** "quarterly": base applies per quarter; "annual": per financial year (Payday Super). */
    maxContributionBase: { period: "quarterly" | "annual"; cents: Cents };
    paydaySuper: boolean;
  };
  residentBrackets: Bracket[];
  medicareLevyBps: number;
  sources: Record<string, string>;
}

const SOURCES_COMMON = {
  gstRegistration: "https://www.ato.gov.au/businesses-and-organisations/gst-excise-and-indirect-taxes/gst/registering-for-gst",
  taxInvoice: "https://www.ato.gov.au/businesses-and-organisations/gst-excise-and-indirect-taxes/gst/tax-invoices",
  noAbnWithholding: "https://www.ato.gov.au/businesses-and-organisations/hiring-and-paying-your-workers/payg-withholding/payments-you-need-to-withhold-from/payments-to-suppliers/withholding-if-abn-not-provided",
  bas: "https://www.ato.gov.au/businesses-and-organisations/preparing-lodging-and-paying/business-activity-statements-bas",
  instantAssetWriteOff: "https://www.ato.gov.au/businesses-and-organisations/income-deductions-and-concessions/depreciation-and-capital-expenses-and-allowances/simpler-depreciation-for-small-business/instant-asset-write-off",
  residentRates: "https://www.ato.gov.au/tax-rates-and-codes/tax-rates-australian-residents",
};

const COMMON = {
  gstRegistration: { standardCents: 7_500_000, nonProfitCents: 15_000_000, taxiRideSourcingCents: 0 },
  taxInvoice: { receiptOnlyUpToCents: 8_250, buyerIdentityFromCents: 100_000 },
  noAbnWithholding: { rateBps: 4_700, thresholdExclGstCents: 7_500 },
  bas: { monthlyFromCents: 2_000_000_000, smallBusinessBelowCents: 1_000_000_000 },
  instantAssetWriteOff: { costBelowCents: 2_000_000, aggregatedTurnoverBelowCents: 1_000_000_000 },
  medicareLevyBps: 200,
} as const;

export const TAX_TABLES: Record<FinancialYear, TaxTable> = {
  "2025-26": {
    fy: "2025-26",
    ...COMMON,
    carLimitCents: 6_967_400,
    superGuarantee: {
      rateBps: 1_200,
      maxContributionBase: { period: "quarterly", cents: 6_250_000 },
      paydaySuper: false,
    },
    residentBrackets: [
      { overCents: 0, rateBps: 0 },
      { overCents: 1_820_000, rateBps: 1_600 },
      { overCents: 4_500_000, rateBps: 3_000 },
      { overCents: 13_500_000, rateBps: 3_700 },
      { overCents: 19_000_000, rateBps: 4_500 },
    ],
    sources: {
      ...SOURCES_COMMON,
      carLimit: "https://www.ato.gov.au/businesses-and-organisations/gst-excise-and-indirect-taxes/gst/in-detail/your-industry/motor-vehicle-and-transport/gst-and-motor-vehicles/purchasing-a-motor-vehicle",
      superGuarantee: "https://www.ato.gov.au/tax-rates-and-codes/key-superannuation-rates-and-thresholds/super-guarantee",
    },
  },
  "2026-27": {
    fy: "2026-27",
    ...COMMON,
    // Checked 2026-12-07: ATO "Car thresholds from 1 July" ($69,883).
    carLimitCents: 6_988_300,
    superGuarantee: {
      rateBps: 1_200,
      // Checked 2026-12-07: ATO "Maximum contribution base" under Payday Super ($270,830 a year).
      maxContributionBase: { period: "annual", cents: 27_083_000 },
      paydaySuper: true,
    },
    // Checked 2026-12-07: 16% → 15% from 1 July 2026 (Treasury Laws Amendment (More Cost of Living Relief) Act 2025).
    residentBrackets: [
      { overCents: 0, rateBps: 0 },
      { overCents: 1_820_000, rateBps: 1_500 },
      { overCents: 4_500_000, rateBps: 3_000 },
      { overCents: 13_500_000, rateBps: 3_700 },
      { overCents: 19_000_000, rateBps: 4_500 },
    ],
    sources: {
      ...SOURCES_COMMON,
      carLimit: "https://www.ato.gov.au/businesses-and-organisations/gst-excise-and-indirect-taxes/gst/in-detail/your-industry/motor-vehicle-and-transport/gst-and-motor-vehicles/purchasing-a-motor-vehicle",
      superGuarantee: "https://www.ato.gov.au/businesses-and-organisations/super-for-employers/paying-super-on-payday/what-payments-are-qualifying-earnings/maximum-contributions-base",
    },
  },
};

/** "2026-09-30" → "2026-27". Throws for a year this engine has no table for. */
export function financialYearOf(isoDate: string): FinancialYear {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(isoDate);
  if (!m) throw new RangeError(`not an ISO date: ${isoDate}`);
  const year = Number(m[1]);
  const startYear = Number(m[2]) >= 7 ? year : year - 1;
  const fy = `${startYear}-${String((startYear + 1) % 100).padStart(2, "0")}`;
  if (!(fy in TAX_TABLES)) throw new RangeError(`no tax table for financial year ${fy}`);
  return fy as FinancialYear;
}

export function tableFor(isoDate: string): TaxTable {
  return TAX_TABLES[financialYearOf(isoDate)];
}

/** Payday Super applies to qualifying earnings paid on or after this date. */
export const PAYDAY_SUPER_START = "2026-07-01";
export const PAYDAY_SUPER_BUSINESS_DAYS = 7;
/** Records must be kept for 5 years (longer in some cases, e.g. while a dispute is open). */
export const RECORD_RETENTION_YEARS = 5;
