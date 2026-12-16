// Live check of a supplier's ABN against the Australian Business Register.
//
// A valid checksum only proves an ABN is well-formed. A cancelled ABN, or one
// whose holder was not registered for GST when the invoice was issued, can
// still pass it. This asks the ABR for the ABN's full history and answers
// "active and GST-registered on the invoice date", not just "today".
//
// It uses the ABR XML search with historical details, because the ABR JSON
// endpoint (AbnDetails.aspx) only returns the current status and the current
// GST start date: it cannot say whether a now-cancelled ABN, or a business
// that has since left GST, was active or registered on a past date.
//
// The service is free but needs a GUID (register at abr.business.gov.au,
// "Web services"). Set it with: wrangler secret put ABR_GUID
// Results are cached in KV for 24 hours. The engine records what was found,
// so a replay of the transaction gives the same answer.

import { normalizeAbn } from "./abn";

export interface Period {
  from: string;
  /** null when the period is still open. */
  to: string | null;
}

export interface AbrRecord {
  found: boolean;
  entityName: string | null;
  /** Periods during which the ABN was active. */
  active: Period[];
  /** Periods during which the holder was registered for GST. */
  gst: Period[];
}

export interface SupplierStatus {
  abn: string;
  /** "abr": the register answered. "unavailable": it did not (timeout, error). "not_configured": no ABR_GUID. "demo": not looked up (public demo). */
  source: "abr" | "unavailable" | "not_configured" | "demo";
  /** The date the status is for: the invoice date. */
  asAt: string;
  activeOnDate: boolean | null;
  gstRegisteredOnDate: boolean | null;
  entityName: string | null;
}

const OPEN_END = "0001-01-01";
const CACHE_TTL_SECONDS = 24 * 60 * 60;

function blocks(xml: string, tag: string): string[] {
  const re = new RegExp(`<${tag}>([\\s\\S]*?)</${tag}>`, "g");
  return [...xml.matchAll(re)].map((m) => m[1]!);
}

function field(xml: string, tag: string): string | null {
  const m = new RegExp(`<${tag}>([^<]*)</${tag}>`).exec(xml);
  return m ? m[1]!.trim() : null;
}

function period(block: string): Period | null {
  const from = field(block, "effectiveFrom");
  if (!from) return null;
  const to = field(block, "effectiveTo");
  return { from: from.slice(0, 10), to: !to || to.startsWith(OPEN_END) ? null : to.slice(0, 10) };
}

/** Parses an ABR SearchByABNv202001 response (with historical details). */
export function parseAbrXml(xml: string): AbrRecord {
  if (/<exception>/.test(xml) || !/<businessEntity\d*>/.test(xml)) return { found: false, entityName: null, active: [], gst: [] };
  const active = blocks(xml, "entityStatus")
    .filter((b) => field(b, "entityStatusCode") === "Active")
    .flatMap((b) => period(b) ?? []);
  const gst = blocks(xml, "goodsAndServicesTax").flatMap((b) => period(b) ?? []);
  const name =
    field(blocks(xml, "mainName")[0] ?? "", "organisationName") ??
    [field(xml, "givenName"), field(xml, "familyName")].filter(Boolean).join(" ") ??
    null;
  return { found: true, entityName: name || null, active, gst };
}

const covers = (ps: Period[], date: string) => ps.some((p) => p.from <= date && (p.to === null || date <= p.to));

/** What the record says about one date. */
export function statusOn(abn: string, record: AbrRecord, date: string): SupplierStatus {
  if (!record.found) return { abn, source: "abr", asAt: date, activeOnDate: false, gstRegisteredOnDate: false, entityName: null };
  return { abn, source: "abr", asAt: date, activeOnDate: covers(record.active, date), gstRegisteredOnDate: covers(record.gst, date), entityName: record.entityName };
}

export interface AbrDeps {
  guid: string | undefined;
  cache: KVNamespace;
  fetchImpl?: typeof fetch;
}

/** Looks up `abn` and reports its status on `date`. Never throws: a failure is reported as "unavailable". */
export async function supplierStatus(rawAbn: string, date: string, deps: AbrDeps): Promise<SupplierStatus> {
  const abn = normalizeAbn(rawAbn);
  const unknown = (source: SupplierStatus["source"]): SupplierStatus => ({ abn, source, asAt: date, activeOnDate: null, gstRegisteredOnDate: null, entityName: null });
  if (!deps.guid) return unknown("not_configured");

  const key = `abr:v1:${abn}`;
  try {
    const cached = await deps.cache.get(key);
    if (cached) return statusOn(abn, JSON.parse(cached) as AbrRecord, date);
  } catch {
    // A cache miss or error just means asking the register.
  }

  const url = new URL("https://abr.business.gov.au/abrxmlsearch/AbrXmlSearch.asmx/SearchByABNv202001");
  url.searchParams.set("searchString", abn);
  url.searchParams.set("includeHistoricalDetails", "Y");
  url.searchParams.set("authenticationGuid", deps.guid);
  try {
    const res = await (deps.fetchImpl ?? fetch)(url.toString(), { signal: AbortSignal.timeout(5_000) });
    if (!res.ok) return unknown("unavailable");
    const xml = await res.text();
    // A bad GUID comes back as an exception too; only cache answers about the ABN itself.
    if (/authentication|GUID/i.test(field(xml, "exceptionDescription") ?? "")) return unknown("unavailable");
    const record = parseAbrXml(xml);
    await deps.cache.put(key, JSON.stringify(record), { expirationTtl: CACHE_TTL_SECONDS }).catch(() => undefined);
    return statusOn(abn, record, date);
  } catch {
    return unknown("unavailable");
  }
}
