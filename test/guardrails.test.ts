// Audit guardrails: the document arithmetic gate, printed GST codes and mixed
// supplies, the $82.50 tax-invoice rule, the live ABR check, duplicate
// fingerprints, redaction, rate-limit retries and the public demo.

import { describe, expect, it } from "vitest";
import worker from "../src/index";
import { readFileSync } from "node:fs";
import { parseAbrHistoryHtml, parseAbrXml, PUBLIC_LOOKUP_USER_AGENT, statusOn, supplierStatus, type SupplierStatus } from "../src/abr-lookup";
import { classifyWithCascade, openRouterCall, RateLimitedError, type AiDeps } from "../src/ai-auditor";
import { runDemo } from "../src/demo";
import { checkDocumentMath } from "../src/math-gate";
import { duplicateFingerprint, normalizeInvoiceNumber, processMessage } from "../src/pipeline";
import { safeLog, scrub } from "../src/redact";
import { apportion, classifyDeterministic, evaluateTransaction, type Classified, type TenantProfile } from "../src/rules-engine";
import { transactionSchema } from "../src/schemas";
import { fakeEnv, fakeKV, purchase, seedKey, seedTenant, VALID_ABN } from "./helpers";

const TENANT: TenantProfile = { gstRegistered: true, roundingMethod: "invoice", aggregatedTurnoverCents: 50_000_000, stateHolidays: new Set(), mealEntertainmentMethod: "actual" };
const TODAY = "2026-12-07";
const codes = (fs: Array<{ code: string }>) => fs.map((f) => f.code);
/** Deterministic classification with the purchase default for anything a model would have placed. */
const classify = (tx: ReturnType<typeof transactionSchema.parse>): Classified[] =>
  classifyDeterministic(tx).map((c, i) => c ?? { gstTreatment: "gst_free", category: tx.lines[i]!.category, source: "rule", confidence: 0, reason: "default" });
const evaluate = (raw: Record<string, unknown>, supplier: SupplierStatus | null = null) => {
  const tx = transactionSchema.parse(purchase(raw));
  return evaluateTransaction(tx, classify(tx), TENANT, TODAY, supplier);
};

describe("document arithmetic gate", () => {
  it("passes when subtotal + GST = total within 2 cents", () => {
    const tx = transactionSchema.parse(purchase({ statedSubtotalCents: 100_001, statedGstCents: 10_000, statedTotalCents: 110_000 }));
    expect(checkDocumentMath(tx, 110_000)).toEqual([]);
  });

  it("flags subtotal + GST ≠ total with the exact discrepancy", () => {
    const tx = transactionSchema.parse(purchase({ statedSubtotalCents: 100_000, statedGstCents: 10_000, statedTotalCents: 110_500 }));
    const [f, ...rest] = checkDocumentMath(tx, 110_000).filter((x) => x.code === "DOC_TOTAL_MISMATCH");
    expect(rest).toEqual([]);
    expect(f!.detail).toEqual({ check: "subtotal_plus_gst_equals_total", expectedCents: 110_000, actualCents: 110_500, differenceCents: 500, toleranceCents: 2 });
    expect(f!.message).toContain("out by $5.00");
  });

  it("flags lines that do not add up to the printed total (a dropped line)", () => {
    const tx = transactionSchema.parse(purchase({ statedTotalCents: 132_000 }));
    expect(codes(checkDocumentMath(tx, 110_000))).toContain("DOC_LINES_TOTAL_MISMATCH");
  });

  it("checks GST is 10% of the subtotal when every line is marked taxable, within 5 cents", () => {
    const ok = transactionSchema.parse(purchase({ statedSubtotalCents: 100_000, statedGstCents: 10_004, statedTotalCents: 110_004 }));
    expect(codes(checkDocumentMath(ok, 110_004))).not.toContain("DOC_GST_RATE_MISMATCH");
    const bad = transactionSchema.parse(purchase({ statedSubtotalCents: 100_000, statedGstCents: 9_000, statedTotalCents: 109_000 }));
    const f = checkDocumentMath(bad, 109_000).find((x) => x.code === "DOC_GST_RATE_MISMATCH")!;
    expect(f.detail).toMatchObject({ expectedCents: 10_000, actualCents: 9_000, differenceCents: -1_000 });
  });

  it("flags GST above 1/11 of the total as impossible", () => {
    const tx = transactionSchema.parse(purchase({ statedGstCents: 20_000, statedTotalCents: 110_000, taxInvoice: undefined }));
    expect(codes(checkDocumentMath(tx, 110_000))).toContain("DOC_GST_EXCEEDS_MAXIMUM");
  });

  it("routes a failed check to review through an error finding", () => {
    const ev = evaluate({ statedSubtotalCents: 100_000, statedGstCents: 10_000, statedTotalCents: 120_000 });
    const f = ev.findings.find((x) => x.code === "DOC_TOTAL_MISMATCH")!;
    expect(f.severity).toBe("error");
    expect(f.detail).toMatchObject({ differenceCents: 10_000 });
  });
});

describe("printed GST codes and mixed supplies", () => {
  const docket = (lines: Array<Record<string, unknown>>, extra: Record<string, unknown> = {}) => ({
    taxInvoice: undefined,
    counterparty: { name: "Corner Grocer", abn: VALID_ABN },
    statedGstCents: 200,
    statedTotalCents: 7_200,
    lines,
    ...extra,
  });

  it("classifies lines from the docket's own GST markers", () => {
    const tx = transactionSchema.parse(purchase(docket([
      { description: "milk", amountCents: 5_000, printedTaxable: false },
      { description: "detergent", amountCents: 2_200, printedTaxable: true, printedTaxCode: "*" },
    ])));
    const c = classifyDeterministic(tx);
    expect(c.map((x) => x?.gstTreatment)).toEqual(["gst_free", "taxable"]);
    expect(c[1]!.reason).toContain('"*"');
    const ev = evaluateTransaction(tx, c as Classified[], TENANT, TODAY);
    expect(ev.totals.gstCents).toBe(200);
    expect(ev.totals.creditClaimableCents).toBe(200);
    expect(codes(ev.findings)).not.toContain("MIXED_GST_SUPPLY");
    expect(codes(ev.findings)).not.toContain("GST_MISMATCH");
  });

  it("uses the printed GST, not 1/11, on a mixed docket without line codes", () => {
    const ev = evaluate(docket([
      { description: "milk, bread, fruit", amountCents: 5_000 },
      { description: "dishwashing liquid", amountCents: 2_200 },
    ]));
    expect(codes(ev.findings)).toContain("MIXED_GST_SUPPLY");
    expect(codes(ev.findings)).not.toContain("GST_MISMATCH");
    expect(ev.totals.gstCents).toBe(200); // 1/11 of $72 would be $6.55
    expect(ev.totals.creditClaimableCents).toBe(200);
    expect(ev.bas.gst1b).toBe(200);
    expect(ev.lines.reduce((a, l) => a + l.inclCents, 0)).toBe(7_200);
  });

  it("treats GST of exactly 10% as a standard supply, not mixed", () => {
    const ev = evaluate(docket([{ description: "detergent", amountCents: 2_200 }], { statedGstCents: 200, statedTotalCents: 2_200 }));
    expect(codes(ev.findings)).not.toContain("MIXED_GST_SUPPLY");
    expect(ev.totals.gstCents).toBe(200);
  });

  it("apportions exactly, largest remainder first", () => {
    expect(apportion(200, [5_000, 2_200])).toEqual([139, 61]);
    expect(apportion(100, [1, 1, 1])).toEqual([34, 33, 33]);
    expect(apportion(0, [5, 5])).toEqual([0, 0]);
  });
});

describe("tax invoice hard rule ($82.50)", () => {
  it("holds the GST claim over $82.50 when the document is not a tax invoice", () => {
    const ev = evaluate({ taxInvoice: { ...purchase().taxInvoice!, labelledTaxInvoice: false } });
    const f = ev.findings.find((x) => x.code === "NON_COMPLIANT_TAX_INVOICE")!;
    expect(f.severity).toBe("error");
    expect(f.message).toMatch(/^Non-Compliant Tax Invoice — Hold GST Claim/);
    expect(ev.totals.creditClaimableCents).toBe(0);
  });

  it("holds it when the supplier ABN fails the checksum", () => {
    const bad = "51824753557";
    const ev = evaluate({ counterparty: { name: "X", abn: bad }, taxInvoice: { ...purchase().taxInvoice!, sellerAbn: bad } });
    expect(codes(ev.findings)).toEqual(expect.arrayContaining(["NON_COMPLIANT_TAX_INVOICE", "ABN_INVALID"]));
    expect(ev.totals.creditClaimableCents).toBe(0);
  });

  it("does not apply at $82.50 or less", () => {
    const ev = evaluate({ taxInvoice: undefined, lines: [{ description: "lunch supplies", amountCents: 8_250, gstTreatment: "taxable" }] });
    expect(codes(ev.findings)).not.toContain("NON_COMPLIANT_TAX_INVOICE");
    expect(ev.totals.creditClaimableCents).toBe(750);
  });
});

const ABR_XML = (body: string) => `<?xml version="1.0" encoding="utf-8"?><ABRPayloadSearchResults><response><businessEntity202001>${body}</businessEntity202001></response></ABRPayloadSearchResults>`;
const CANCELLED_AND_DEREGISTERED = ABR_XML(`
  <ABN><identifierValue>${VALID_ABN}</identifierValue><isCurrentIndicator>Y</isCurrentIndicator></ABN>
  <entityStatus><entityStatusCode>Cancelled</entityStatusCode><effectiveFrom>2026-10-01</effectiveFrom><effectiveTo>0001-01-01</effectiveTo></entityStatus>
  <entityStatus><entityStatusCode>Active</entityStatusCode><effectiveFrom>2015-03-01</effectiveFrom><effectiveTo>2026-09-30</effectiveTo></entityStatus>
  <goodsAndServicesTax><effectiveFrom>2016-07-01</effectiveFrom><effectiveTo>2026-06-30</effectiveTo></goodsAndServicesTax>
  <mainName><organisationName>DODGY SUBBIES PTY LTD</organisationName><effectiveFrom>2015-03-01</effectiveFrom></mainName>`);

describe("live ABR check", () => {
  it("answers as at the invoice date from the ABN's history", () => {
    const rec = parseAbrXml(CANCELLED_AND_DEREGISTERED);
    expect(rec.entityName).toBe("DODGY SUBBIES PTY LTD");
    expect(statusOn(VALID_ABN, rec, "2026-05-01")).toMatchObject({ activeOnDate: true, gstRegisteredOnDate: true });
    expect(statusOn(VALID_ABN, rec, "2026-08-01")).toMatchObject({ activeOnDate: true, gstRegisteredOnDate: false });
    expect(statusOn(VALID_ABN, rec, "2026-11-01")).toMatchObject({ activeOnDate: false, gstRegisteredOnDate: false });
  });

  it("treats an ABN the register does not know as not active", () => {
    const xml = "<ABRPayloadSearchResults><response><exception><exceptionDescription>Search text is not a valid ABN or ACN</exceptionDescription></exception></response></ABRPayloadSearchResults>";
    expect(statusOn(VALID_ABN, parseAbrXml(xml), "2026-08-01")).toMatchObject({ activeOnDate: false });
  });

  it("calls the real ABR search with history, caches it, and never throws", async () => {
    const cache = fakeKV();
    const urls: string[] = [];
    const fetchImpl = (async (u: string) => {
      urls.push(u);
      return new Response(CANCELLED_AND_DEREGISTERED, { status: 200 });
    }) as unknown as typeof fetch;
    const s1 = await supplierStatus("51 824 753 556", "2026-08-01", { guid: "test-guid", cache, fetchImpl });
    const s2 = await supplierStatus(VALID_ABN, "2026-11-01", { guid: "test-guid", cache, fetchImpl });
    expect(urls).toHaveLength(1);
    expect(urls[0]).toMatch(/^https:\/\/abr\.business\.gov\.au\/abrxmlsearch\/AbrXmlSearch\.asmx\/SearchByABNv202001\?/);
    expect(urls[0]).toContain("includeHistoricalDetails=Y");
    expect(s1).toMatchObject({ source: "abr", activeOnDate: true, gstRegisteredOnDate: false });
    expect(s2).toMatchObject({ source: "abr", activeOnDate: false });

    const down = await supplierStatus(VALID_ABN, "2026-08-01", { guid: "g", cache: fakeKV(), fetchImpl: (async () => { throw new Error("timeout"); }) as unknown as typeof fetch });
    expect(down).toMatchObject({ source: "unavailable", activeOnDate: null });
    const noKey = await supplierStatus(VALID_ABN, "2026-08-01", { guid: undefined, publicLookup: false, cache: fakeKV() });
    expect(noKey).toMatchObject({ source: "not_configured", activeOnDate: null });
  });

  describe("public ABN Lookup fallback (no GUID)", () => {
    // Real pages saved from abr.business.gov.au, trimmed to the ABN details table.
    const TELSTRA = readFileSync(new URL("./fixtures/abn-history-telstra.html", import.meta.url), "utf8");
    const INVALID = readFileSync(new URL("./fixtures/abn-invalid.html", import.meta.url), "utf8");
    const NOT_FOUND = readFileSync(new URL("./fixtures/abn-not-found.html", import.meta.url), "utf8");
    // The same page for a supplier that left GST, then had its ABN cancelled.
    const CANCELLED = TELSTRA.replace("TELSTRA CORPORATION LIMITED", "DODGY SUBBIES PTY LTD")
      .replace(/(<td>Active<\/td>\s*<td>01&nbsp;Nov&nbsp;1999<\/td>\s*<td>)\(current\)/, "$130&nbsp;Sep&nbsp;2026</td></tr><tr><td>Cancelled</td><td>01&nbsp;Oct&nbsp;2026</td><td>(current)")
      .replace(/(<td>Registered<\/td>\s*<td>01&nbsp;Jul&nbsp;2000<\/td>\s*<td>)\(current\)/, "$130&nbsp;Jun&nbsp;2026");

    it("reads status and GST periods from the real page", () => {
      const rec = parseAbrHistoryHtml(TELSTRA)!;
      expect(rec).toMatchObject({ found: true, entityName: "TELSTRA CORPORATION LIMITED" });
      expect(rec.active).toEqual([{ from: "1999-11-01", to: null }]);
      expect(rec.gst).toEqual([{ from: "2000-07-01", to: null }]);
      expect(statusOn("33051775556", rec, "2026-12-10")).toMatchObject({ activeOnDate: true, gstRegisteredOnDate: true });
      expect(statusOn("33051775556", rec, "2000-06-30")).toMatchObject({ activeOnDate: true, gstRegisteredOnDate: false });
    });

    it("answers as at the invoice date for a cancelled, deregistered supplier", () => {
      const rec = parseAbrHistoryHtml(CANCELLED)!;
      expect(rec.entityName).toBe("DODGY SUBBIES PTY LTD");
      expect(statusOn(VALID_ABN, rec, "2026-05-01")).toMatchObject({ activeOnDate: true, gstRegisteredOnDate: true });
      expect(statusOn(VALID_ABN, rec, "2026-08-01")).toMatchObject({ activeOnDate: true, gstRegisteredOnDate: false });
      expect(statusOn(VALID_ABN, rec, "2026-11-01")).toMatchObject({ activeOnDate: false, gstRegisteredOnDate: false });
    });

    it("only says 'not found' when the page says Invalid ABN; anything unexpected is unavailable", () => {
      expect(parseAbrHistoryHtml(INVALID)).toEqual({ found: false, entityName: null, active: [], gst: [] });
      // Passes the checksum but was never issued: not active, so withholding applies.
      expect(parseAbrHistoryHtml(NOT_FOUND)).toEqual({ found: false, entityName: null, active: [], gst: [] });
      expect(parseAbrHistoryHtml("<html><title>Just a moment...</title></html>")).toBeNull();
      expect(parseAbrHistoryHtml(TELSTRA.replace(/ABN Status/, "Status of ABN"))).toBeNull();
      expect(parseAbrHistoryHtml(TELSTRA.replace(/(<td>Active<\/td>\s*<td>)01&nbsp;Nov&nbsp;1999/, "$1sometime in 1999"))).toBeNull();
    });

    it("fetches the history page once, identifies itself, caches, and never throws", async () => {
      const cache = fakeKV();
      const calls: { url: string; ua: string | null }[] = [];
      const fetchImpl = (async (u: string, init?: RequestInit) => {
        calls.push({ url: u, ua: new Headers(init?.headers).get("user-agent") });
        return new Response(CANCELLED, { status: 200 });
      }) as unknown as typeof fetch;
      const s1 = await supplierStatus("51 824 753 556", "2026-08-01", { guid: undefined, cache, fetchImpl });
      const s2 = await supplierStatus(VALID_ABN, "2026-11-01", { guid: undefined, cache, fetchImpl });
      expect(calls).toEqual([{ url: `https://abr.business.gov.au/AbnHistory/View?id=${VALID_ABN}`, ua: PUBLIC_LOOKUP_USER_AGENT }]);
      expect(s1).toMatchObject({ source: "abr", via: "public_lookup", activeOnDate: true, gstRegisteredOnDate: false, entityName: "DODGY SUBBIES PTY LTD" });
      expect(s2).toMatchObject({ source: "abr", via: "public_lookup", activeOnDate: false });

      const page = (body: string, status = 200) => (async () => new Response(body, { status })) as unknown as typeof fetch;
      const blocked = await supplierStatus(VALID_ABN, "2026-08-01", { guid: undefined, cache: fakeKV(), fetchImpl: page("<html>Just a moment...</html>") });
      expect(blocked).toMatchObject({ source: "unavailable", activeOnDate: null });
      const err = await supplierStatus(VALID_ABN, "2026-08-01", { guid: undefined, cache: fakeKV(), fetchImpl: page("", 503) });
      expect(err).toMatchObject({ source: "unavailable" });
      const unknownAbn = await supplierStatus(VALID_ABN, "2026-08-01", { guid: undefined, cache: fakeKV(), fetchImpl: page(INVALID) });
      expect(unknownAbn).toMatchObject({ source: "abr", activeOnDate: false });
    });

    it("prefers the GUID web service when a GUID is set", async () => {
      const urls: string[] = [];
      const fetchImpl = (async (u: string) => { urls.push(u); return new Response(CANCELLED_AND_DEREGISTERED); }) as unknown as typeof fetch;
      const s = await supplierStatus(VALID_ABN, "2026-05-01", { guid: "g", cache: fakeKV(), fetchImpl });
      expect(urls[0]).toContain("AbrXmlSearch.asmx");
      expect(s.via).toBe("web_services");
    });

    it("a cancelled supplier on the public page blocks the credit and triggers withholding", () => {
      const ev = evaluate({}, statusOn(VALID_ABN, parseAbrHistoryHtml(CANCELLED)!, "2026-11-01"));
      expect(ev.findings.map((f) => f.code)).toContain("ABN_NOT_ACTIVE");
      expect(ev.totals.creditClaimableCents).toBe(0);
    });
  });

  it("labels a passing check as public ABN Lookup data, not an endorsement", () => {
    const rec = parseAbrXml(CANCELLED_AND_DEREGISTERED);
    const ev = evaluate({ date: "2026-05-01", taxInvoice: { ...purchase().taxInvoice!, issueDate: "2026-05-01" } }, statusOn(VALID_ABN, rec, "2026-05-01"));
    const f = ev.findings.find((x) => x.code === "ABR_VERIFIED")!;
    expect(f.message).toBe("Verified via public ABN Lookup data: DODGY SUBBIES PTY LTD was active and registered for GST on 2026-05-01");
    expect(ev.totals.creditClaimableCents).toBe(10_000);
  });

  it("shows a pending badge without an ABR GUID instead of failing", () => {
    const ev = evaluate({}, { abn: VALID_ABN, source: "not_configured", asAt: "2026-08-14", activeOnDate: null, gstRegisteredOnDate: null, entityName: null });
    const f = ev.findings.find((x) => x.code === "ABR_PENDING")!;
    expect(f).toMatchObject({ severity: "info", message: "ABR Check: Pending API Key (Format Valid)" });
    expect(ev.totals.creditClaimableCents).toBe(10_000);
  });

  it("holds the credit when the supplier was not GST-registered on the invoice date", () => {
    const supplier = statusOn(VALID_ABN, parseAbrXml(CANCELLED_AND_DEREGISTERED), "2026-08-14");
    const ev = evaluate({}, supplier);
    expect(codes(ev.findings)).toEqual(expect.arrayContaining(["SUPPLIER_NOT_GST_REGISTERED", "NON_COMPLIANT_TAX_INVOICE"]));
    expect(ev.totals.creditClaimableCents).toBe(0);
    expect(ev.bas.gst1b).toBe(0);
  });

  it("treats an ABN cancelled before the invoice date as no ABN: credit held and 47% withheld", () => {
    const supplier = statusOn(VALID_ABN, parseAbrXml(CANCELLED_AND_DEREGISTERED), "2026-11-05");
    const ev = evaluate({ date: "2026-11-05", taxInvoice: { ...purchase().taxInvoice!, issueDate: "2026-11-05" } }, supplier);
    expect(codes(ev.findings)).toEqual(expect.arrayContaining(["ABN_NOT_ACTIVE", "NO_ABN_WITHHOLDING"]));
    expect(ev.withholding).toMatchObject({ required: true, amountCents: 51_700, reason: "supplier's ABN was not active on the invoice date" });
    expect(ev.totals.creditClaimableCents).toBe(0);
  });
});

describe("redaction", () => {
  it("removes BSBs, account numbers, TFNs and card numbers, keeps ABNs and amounts", () => {
    const text = "Pay BSB 062-000 Acc 1234 5678, TFN 123 456 782, card 4111 1111 1111 1111. ABN 51 824 753 556, INV-100, $1,100.00, qty 12";
    const out = scrub(text);
    expect(out).toContain("BSB [BSB]");
    expect(out).toContain("Acc [ACCOUNT]");
    expect(out).toContain("TFN [TFN]");
    expect(out).toContain("[CARD]");
    expect(out).toContain("ABN 51 824 753 556");
    expect(out).toContain("INV-100, $1,100.00, qty 12");
    expect(out).not.toMatch(/062-000|1234 5678|123 456 782|4111/);
  });

  it("catches an unlabelled valid TFN and a bare BSB + account pair", () => {
    expect(scrub("ref 123456782")).toBe("ref [TFN]");
    expect(scrub("ref 123456789")).toBe("ref 123456789"); // fails the TFN checksum
    expect(scrub("deposit to 062-000 12345678")).toBe("deposit to [BSB] [ACCOUNT]");
  });

  it("scrubs every string in a log line", () => {
    expect(safeLog({ msg: "bad row", error: "acct no 98765432" })).toBe('{"msg":"bad row","error":"acct no [ACCOUNT]"}');
  });

  it("sends the model a scrubbed description", async () => {
    let seen = "";
    const deps: AiDeps = {
      cheap: async (_m, _s, user) => {
        seen = user;
        return JSON.stringify({ lines: [{ index: 0, gstTreatment: "taxable", category: "general", confidence: 0.95, reason: "x" }], anomalies: [] });
      },
      top: async () => "",
      cheapModel: "c",
      topModel: "t",
    };
    const tx = transactionSchema.parse(purchase({ description: "Pay to BSB 062-000 Acc 12345678", lines: [{ description: "widgets, TFN 123456782", amountCents: 5_500 }] }));
    await classifyWithCascade(tx, classifyDeterministic(tx), deps);
    expect(seen).not.toMatch(/062-000|12345678|123456782/);
    expect(seen).toContain("[BSB]");
  });
});

describe("zero retention and rate limits", () => {
  it("asks OpenRouter for zero-data-retention providers only", async () => {
    let body: Record<string, unknown> = {};
    const fetchImpl = (async (_u: string, init: RequestInit) => {
      body = JSON.parse(init.body as string);
      return new Response(JSON.stringify({ choices: [{ message: { content: "{}" } }] }), { status: 200 });
    }) as unknown as typeof fetch;
    await openRouterCall("k", fetchImpl)("m", "s", "u");
    expect(body.provider).toEqual({ data_collection: "deny", zdr: true });
  });

  it("turns a 429 into RateLimitedError with Retry-After", async () => {
    const fetchImpl = (async () => new Response("slow down", { status: 429, headers: { "retry-after": "30" } })) as unknown as typeof fetch;
    await expect(openRouterCall("k", fetchImpl)("m", "s", "u")).rejects.toMatchObject({ name: "RateLimitedError", retryAfterSeconds: 30 });
  });

  const limited = async () => {
    throw new RateLimitedError("x", 20);
  };
  const tx = () => transactionSchema.parse(purchase({ lines: [{ description: "mystery item", amountCents: 5_500 }] }));

  it("throws so the queue retries the transaction later, instead of guessing", async () => {
    const t = tx();
    await expect(classifyWithCascade(t, classifyDeterministic(t), { cheap: limited, top: limited, cheapModel: "c", topModel: "t" })).rejects.toBeInstanceOf(RateLimitedError);
  });

  it("falls to the top tier when only the cheap tier is limited", async () => {
    const t = tx();
    const top = async () => JSON.stringify({ lines: [{ index: 0, gstTreatment: "gst_free", category: "general", confidence: 0.9, reason: "x" }], anomalies: [] });
    const r = await classifyWithCascade(t, classifyDeterministic(t), { cheap: limited, top, cheapModel: "c", topModel: "t" });
    expect(r.tier).toBe("top");
  });

  it("on late attempts, takes the conservative default and review instead", async () => {
    const t = tx();
    const r = await classifyWithCascade(t, classifyDeterministic(t), { cheap: limited, top: limited, cheapModel: "c", topModel: "t", retryOnRateLimit: false });
    expect(r).toMatchObject({ tier: "default", needsReview: true });
  });
});

describe("duplicate fingerprint", () => {
  it("normalises invoice numbers", () => {
    expect(normalizeInvoiceNumber("INV-00100")).toBe("100");
    expect(normalizeInvoiceNumber("inv 100")).toBe("100");
    expect(normalizeInvoiceNumber("#100")).toBe("100");
    expect(normalizeInvoiceNumber("TI-7781")).toBe("TI7781");
    expect(normalizeInvoiceNumber("  ")).toBeNull();
    expect(duplicateFingerprint(VALID_ABN, "100", "2026-08-14", -110_000)).toBe(`${VALID_ABN}|100|2026-08-14|110000`);
  });

  const noAi: AiDeps = { cheap: async () => "", top: async () => "", cheapModel: "c", topModel: "t" };
  const ctx = { waitUntil: () => {}, passThroughOnException() {} } as unknown as ExecutionContext;
  async function setup() {
    const env = fakeEnv();
    await seedTenant(env);
    const key = await seedKey(env);
    const call = (path: string, init: RequestInit = {}) =>
      worker.fetch(new Request(`https://auditor.test${path}`, { ...init, headers: { Authorization: `Bearer ${key}`, "Content-Type": "application/json" } }), env, ctx);
    const send = async (raw: Record<string, unknown>) => {
      const r = await call("/v1/transactions", { method: "POST", body: JSON.stringify(purchase(raw)) });
      const { id } = (await r.json()) as { id: string };
      for (const m of env.INGEST.sent.splice(0)) await processMessage(m, env, noAi, TODAY);
      return (await (await call(`/v1/transactions/${id}`)).json()) as { id: string; needsReview: boolean; heldFromLedger: boolean; journal: unknown[]; findings: Array<{ code: string; detail?: Record<string, unknown> }> };
    };
    return { env, call, send };
  }

  it("holds a suspected duplicate out of the ledger and the BAS", async () => {
    const { call, send } = await setup();
    const first = await send({});
    const again = await send({ idempotencyKey: "purchase-0002", counterparty: { name: "Officeworks", abn: "51 824 753 556", invoiceNumber: "inv 00100" } });
    expect(first.heldFromLedger).toBe(false);
    expect(again).toMatchObject({ needsReview: true, heldFromLedger: true, journal: [] });
    const f = again.findings.find((x) => x.code === "DUPLICATE_SUSPECTED")!;
    expect(f.detail).toMatchObject({ matchedTxId: first.id });

    const bas = (await (await call("/v1/bas?from=2026-07-01&to=2026-09-30")).json()) as { labelsCents: Record<string, number> };
    expect(bas.labelsCents["1B"]).toBe(10_000); // counted once

    const queue = (await (await call("/v1/review")).json()) as { items: Array<{ id: string; status: string; heldFromLedger: boolean; reasons: Array<{ code: string }> }> };
    const item = queue.items.find((i) => i.id === again.id)!;
    expect(item).toMatchObject({ status: "NEEDS_HUMAN_REVIEW", heldFromLedger: true });
    expect(codes(item.reasons)).toContain("DUPLICATE_SUSPECTED");
  });

  it("flags a reused invoice number with a different total, without holding it", async () => {
    const { send } = await setup();
    await send({});
    const r = await send({ idempotencyKey: "purchase-0002", lines: [{ description: "toner", amountCents: 55_000, gstTreatment: "taxable" }], taxInvoice: { ...purchase().taxInvoice!, gstShownCents: 5_000 } });
    expect(codes(r.findings)).toContain("DUPLICATE_INVOICE");
    expect(r.heldFromLedger).toBe(false);
  });

  it("matches receipts with no invoice number on ABN + exact total within a day", async () => {
    const { send } = await setup();
    const ticket = (key: string, date: string) => ({
      idempotencyKey: key, date, taxInvoice: undefined,
      counterparty: { name: "City Parking", abn: VALID_ABN },
      lines: [{ description: "parking", amountCents: 2_400, gstTreatment: "taxable" }],
    });
    await send(ticket("park-00001", "2026-08-14"));
    expect((await send(ticket("park-00002", "2026-08-15"))).heldFromLedger).toBe(true);
    expect((await send(ticket("park-00003", "2026-08-20"))).heldFromLedger).toBe(false);
  });
});

describe("public demo", () => {
  it("the messy sample lights up the guardrails", () => {
    const r = runDemo("messy")!;
    expect(r.status).toBe("needs_review");
    expect(codes(r.findings)).toEqual(expect.arrayContaining(["DOC_TOTAL_MISMATCH", "DOC_LINES_TOTAL_MISMATCH", "NON_COMPLIANT_TAX_INVOICE", "ABN_INVALID", "NO_ABN_WITHHOLDING"]));
    expect(r.totals.creditClaimableCents).toBe(0);
    expect(r.redactedDescription).not.toMatch(/062-000|1234 5678|123 456 782/);
  });

  it("the docket sample uses the printed GST, and the clean one is approved", () => {
    const d = runDemo("docket")!;
    expect(codes(d.findings)).toContain("MIXED_GST_SUPPLY");
    expect(d.totals.creditClaimableCents).toBe(200);
    const c = runDemo("clean")!;
    expect(c.status).toBe("auto_approved");
    expect(c.totals.creditClaimableCents).toBe(4_600);
    expect(c.findings.find((x) => x.code === "ABR_NOT_RUN")?.message).toBe("ABR Check: Not run in the demo (Format Valid)");
  });

  it("serves the page and audits only built-in samples, without an API key", async () => {
    const env = fakeEnv();
    const ctx = { waitUntil: () => {}, passThroughOnException() {} } as unknown as ExecutionContext;
    const page = await worker.fetch(new Request("https://auditor.test/"), env, ctx);
    expect(page.status).toBe(200);
    expect(await page.text()).toContain("Load messy sample invoice");
    const post = (body: unknown) => worker.fetch(new Request("https://auditor.test/demo/audit", { method: "POST", body: JSON.stringify(body) }), env, ctx);
    expect((await post({ sample: "messy" })).status).toBe(200);
    expect((await post({ sample: "../etc" })).status).toBe(404);
    expect((await post({ tx: purchase() })).status).toBe(404);
  });
});
