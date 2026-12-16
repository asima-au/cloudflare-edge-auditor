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
//
// Without a GUID it falls back to the public ABN Lookup history page
// (abr.business.gov.au/AbnHistory/View), which shows the same status and GST
// periods. Its robots.txt allows general user agents for reference use. The
// fallback identifies itself, is cached for 24 hours per ABN, and reports
// "unavailable" whenever the page is not in the shape it expects, so a site
// change can never mark a real supplier inactive. Turn it off with the
// variable ABR_PUBLIC_LOOKUP = "off".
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
  /** How the register was read when source is "abr". */
  via?: "web_services" | "public_lookup";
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

const MONTHS: Record<string, string> = { jan: "01", feb: "02", mar: "03", apr: "04", may: "05", jun: "06", jul: "07", aug: "08", sep: "09", oct: "10", nov: "11", dec: "12" };

function htmlText(s: string): string {
  return s
    .replace(/<[^>]+>/g, " ")
    .replace(/&nbsp;/g, " ")
    .replace(/&amp;/g, "&")
    .replace(/&#39;|&apos;/g, "'")
    .replace(/&quot;/g, '"')
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/\s+/g, " ")
    .trim();
}

/** "01 Nov 1999" to "1999-11-01"; null for anything else. */
function lookupDate(s: string): string | null {
  const m = /^(\d{1,2}) ([A-Za-z]{3}) (\d{4})$/.exec(s.trim());
  const month = m ? MONTHS[m[2]!.toLowerCase()] : undefined;
  return m && month ? `${m[3]}-${month}-${m[1]!.padStart(2, "0")}` : null;
}

/**
 * Parses the public ABN Lookup history page (/AbnHistory/View?id=ABN).
 * Returns null when the page is not in the expected shape: the caller then
 * reports "unavailable" instead of guessing.
 */
// "Invalid ABN": fails the checksum. "ABN not found": passes it but was never issued.
export function parseAbrHistoryHtml(html: string): AbrRecord | null {
  if (/<title>\s*(Invalid ABN|ABN not found)/i.test(html)) return { found: false, entityName: null, active: [], gst: [] };
  const table = /<table>[\s\S]*?<caption>[\s\S]*?ABN details[\s\S]*?<\/table>/i.exec(html)?.[0];
  if (!table) return null;

  const sections: Record<string, { label: string; from: string; to: string }[]> = {};
  let current: string | null = null;
  for (const row of table.match(/<tr[\s\S]*?<\/tr>/gi) ?? []) {
    const heads = [...row.matchAll(/<th[^>]*>([\s\S]*?)<\/th>/gi)].map((m) => htmlText(m[1]!));
    if (heads.length) {
      current = heads[0]!.toLowerCase();
      sections[current] ??= [];
      continue;
    }
    const cells = [...row.matchAll(/<td[^>]*>([\s\S]*?)<\/td>/gi)].map((m) => htmlText(m[1]!));
    if (current && cells.length === 3) sections[current]!.push({ label: cells[0]!, from: cells[1]!, to: cells[2]! });
  }

  const periods = (rows: { label: string; from: string; to: string }[] | undefined, keep: RegExp): Period[] | null => {
    const out: Period[] = [];
    for (const r of rows ?? []) {
      if (!keep.test(r.label)) continue;
      const from = lookupDate(r.from);
      const to = /current/i.test(r.to) ? null : lookupDate(r.to);
      if (!from || (to === null && !/current/i.test(r.to))) return null;
      out.push({ from, to });
    }
    return out;
  };

  const statusRows = sections["abn status"];
  if (!statusRows?.length) return null;
  const active = periods(statusRows, /^active$/i);
  const gst = periods(sections["goods & services tax (gst)"], /^registered/i);
  if (!active || !gst) return null;
  const names = sections["entity name"] ?? [];
  const name = (names.find((n) => /current/i.test(n.to)) ?? names[0])?.label ?? null;
  return { found: true, entityName: name, active, gst };
}

const covers = (ps: Period[], date: string) => ps.some((p) => p.from <= date && (p.to === null || date <= p.to));

/** What the record says about one date. */
export function statusOn(abn: string, record: AbrRecord, date: string): SupplierStatus {
  if (!record.found) return { abn, source: "abr", asAt: date, activeOnDate: false, gstRegisteredOnDate: false, entityName: null };
  return { abn, source: "abr", asAt: date, activeOnDate: covers(record.active, date), gstRegisteredOnDate: covers(record.gst, date), entityName: record.entityName };
}

export interface AbrDeps {
  guid: string | undefined;
  /** Use the public ABN Lookup page when there is no GUID. Default true. */
  publicLookup?: boolean;
  cache: KVNamespace;
  fetchImpl?: typeof fetch;
}

/** Looks up `abn` and reports its status on `date`. Never throws: a failure is reported as "unavailable". */
export async function supplierStatus(rawAbn: string, date: string, deps: AbrDeps): Promise<SupplierStatus> {
  const abn = normalizeAbn(rawAbn);
  const unknown = (source: SupplierStatus["source"]): SupplierStatus => ({ abn, source, asAt: date, activeOnDate: null, gstRegisteredOnDate: null, entityName: null });
  if (!deps.guid) return deps.publicLookup === false ? unknown("not_configured") : publicLookupStatus(abn, date, deps, unknown);

  const key = `abr:v1:${abn}`;
  try {
    const cached = await deps.cache.get(key);
    if (cached) return { ...statusOn(abn, JSON.parse(cached) as AbrRecord, date), via: "web_services" };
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
    return { ...statusOn(abn, record, date), via: "web_services" };
  } catch {
    return unknown("unavailable");
  }
}

export const PUBLIC_LOOKUP_USER_AGENT = "EdgeAuditor/1.0 (low-volume ABN reference checks; cached 24h)";

async function publicLookupStatus(
  abn: string,
  date: string,
  deps: AbrDeps,
  unknown: (source: SupplierStatus["source"]) => SupplierStatus,
): Promise<SupplierStatus> {
  const key = `abr:web:v1:${abn}`;
  try {
    const cached = await deps.cache.get(key);
    if (cached) return { ...statusOn(abn, JSON.parse(cached) as AbrRecord, date), via: "public_lookup" };
  } catch {
    // Fall through to the page.
  }
  try {
    const res = await (deps.fetchImpl ?? fetch)(`https://abr.business.gov.au/AbnHistory/View?id=${abn}`, {
      headers: { "User-Agent": PUBLIC_LOOKUP_USER_AGENT, Accept: "text/html" },
      signal: AbortSignal.timeout(5_000),
    });
    if (!res.ok) return unknown("unavailable");
    const record = parseAbrHistoryHtml(await res.text());
    if (!record) return unknown("unavailable");
    await deps.cache.put(key, JSON.stringify(record), { expirationTtl: CACHE_TTL_SECONDS }).catch(() => undefined);
    return { ...statusOn(abn, record, date), via: "public_lookup" };
  } catch {
    return unknown("unavailable");
  }
}
