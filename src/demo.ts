// Public demo: a landing page with one-click sample invoices that run through
// the real rules engine and the arithmetic gate. Only the built-in samples
// can be audited here (no uploads, no free-form input), nothing is written to
// D1, R2 or the queue, and no model or register is called, so the page is
// safe to share and costs nothing to run.

import { classifyDeterministic, evaluateTransaction, type Classified, type TenantProfile } from "./rules-engine";
import { transactionSchema, type TransactionInput } from "./schemas";
import { scrub } from "./redact";
import type { SupplierStatus } from "./abr-lookup";
import { isValidAbn, normalizeAbn } from "./abn";

const TENANT: TenantProfile = { gstRegistered: true, roundingMethod: "invoice", aggregatedTurnoverCents: 50_000_000, stateHolidays: new Set(), mealEntertainmentMethod: "actual" };
const TODAY = "2026-12-01";

interface Sample {
  title: string;
  blurb: string;
  tx: unknown;
}

export const SAMPLES: Record<string, Sample> = {
  messy: {
    title: "Messy subcontractor invoice",
    blurb: "Totals that don't add up, a mistyped ABN, not marked as a tax invoice, and bank details in the notes.",
    tx: {
      idempotencyKey: "demo-messy-0001",
      kind: "purchase",
      date: "2026-11-20",
      description: "Electrical works, unit 4. Pay to BSB 062-000 Acc 1234 5678. TFN 123 456 782 on file.",
      currency: "AUD",
      amountsIncludeGst: true,
      counterparty: { name: "Sparky Bros Electrical", abn: "19 508 719 245", invoiceNumber: "INV-0042" },
      lines: [
        { description: "Switchboard upgrade", amountCents: 110_000 },
        { description: "Call-out fee", amountCents: 22_000 },
      ],
      statedSubtotalCents: 120_000,
      statedGstCents: 12_000,
      statedTotalCents: 135_000,
      taxInvoice: { labelledTaxInvoice: false, sellerName: "Sparky Bros Electrical", sellerAbn: "19 508 719 245", issueDate: "2026-11-20", itemsDescribed: true, gstShownCents: 12_000, taxableExtentShown: false },
    },
  },
  docket: {
    title: "Supermarket docket (mixed GST)",
    blurb: "Groceries are GST-free, cleaning products are not. 1/11 of the total would overclaim.",
    tx: {
      idempotencyKey: "demo-docket-0001",
      kind: "purchase",
      date: "2026-11-21",
      description: "Staff kitchen supplies",
      currency: "AUD",
      amountsIncludeGst: true,
      counterparty: { name: "Corner Grocer", abn: "89 706 875 226" },
      lines: [
        { description: "Milk, bread, fruit", amountCents: 5_000 },
        { description: "Dishwashing liquid, sponges", amountCents: 2_200 },
      ],
      statedGstCents: 200,
      statedTotalCents: 7_200,
    },
  },
  clean: {
    title: "Clean tax invoice",
    blurb: "Everything in order: the credit is claimed automatically.",
    tx: {
      idempotencyKey: "demo-clean-0001",
      kind: "purchase",
      date: "2026-11-22",
      description: "Printer and paper",
      currency: "AUD",
      amountsIncludeGst: true,
      counterparty: { name: "Northside Office Supplies", abn: "76 255 083 962", invoiceNumber: "TI-7781" },
      lines: [
        { description: "Laser printer", amountCents: 44_000, printedTaxable: true, printedTaxCode: "GST" },
        { description: "A4 paper, 5 reams", amountCents: 6_600, printedTaxable: true, printedTaxCode: "GST" },
      ],
      statedSubtotalCents: 46_000,
      statedGstCents: 4_600,
      statedTotalCents: 50_600,
      taxInvoice: { labelledTaxInvoice: true, sellerName: "Northside Office Supplies", sellerAbn: "76 255 083 962", issueDate: "2026-11-22", itemsDescribed: true, gstShownCents: 4_600, taxableExtentShown: true },
    },
  },
};

export function runDemo(id: string) {
  const sample = SAMPLES[id];
  if (!sample) return null;
  const tx: TransactionInput = transactionSchema.parse(sample.tx);
  // No model in the demo: lines the rules cannot place get the engine's conservative default.
  const classified: Classified[] = classifyDeterministic(tx).map(
    (c, i) => c ?? { gstTreatment: "gst_free", category: tx.lines[i]!.category, source: "rule", confidence: 0, reason: "conservative default: no GST credit claimed" },
  );
  const abn = tx.taxInvoice?.sellerAbn ?? tx.counterparty.abn;
  const supplier: SupplierStatus | null =
    abn && isValidAbn(abn)
      ? { abn: normalizeAbn(abn), source: "demo", asAt: tx.date, activeOnDate: null, gstRegisteredOnDate: null, entityName: null }
      : null;
  const ev = evaluateTransaction(tx, classified, TENANT, TODAY, supplier);
  const needsReview = ev.findings.some((f) => f.severity === "error");
  return {
    sample: { id, title: sample.title, blurb: sample.blurb },
    document: tx,
    // What a model or a log line would see of the free text.
    redactedDescription: scrub(tx.description),
    status: needsReview ? "needs_review" : "auto_approved",
    totals: ev.totals,
    withholding: ev.withholding,
    lines: ev.lines.map((l) => ({ index: l.index, description: tx.lines[l.index]!.description, inclCents: l.inclCents, gstCents: l.gstCents, creditClaimableCents: l.creditClaimableCents, treatment: l.gstTreatment, reason: classified[l.index]!.reason })),
    findings: ev.findings,
  };
}

export const LANDING_HTML = `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>Edge Auditor demo</title>
<meta name="description" content="Australian GST and BAS guardrails, running at the edge. Load a sample invoice and see what gets held.">
<style>
:root{--bg:#f7f5f2;--card:#fff;--ink:#1c1a1f;--muted:#5f5a66;--line:#e4e0e8;--accent:#7a3cff;--err:#b42318;--errbg:#fdecea;--warn:#8a5a00;--warnbg:#fff4dc;--info:#2b5bb5;--infobg:#e9f0fd;--ok:#1d7a46;--okbg:#e5f5ec}
@media (prefers-color-scheme:dark){:root:not([data-theme=light]){--bg:#141218;--card:#1d1a22;--ink:#f1eef5;--muted:#a9a2b3;--line:#2f2b36;--accent:#b195ff;--err:#ff8a80;--errbg:#3a1816;--warn:#ffcf70;--warnbg:#33270c;--info:#9dbcff;--infobg:#17233b;--ok:#7fdca5;--okbg:#12301f}}
*{box-sizing:border-box}
body{margin:0;background:var(--bg);color:var(--ink);font:16px/1.5 system-ui,-apple-system,"Segoe UI",sans-serif}
main{max-width:760px;margin:0 auto;padding:28px 16px 64px}
h1{font-size:28px;line-height:1.15;margin:0 0 8px;letter-spacing:-.01em}
p.lede{color:var(--muted);margin:0 0 20px}
.buttons{display:flex;flex-wrap:wrap;gap:8px;margin-bottom:20px}
button{font:inherit;border-radius:10px;border:1px solid var(--line);background:var(--card);color:var(--ink);padding:10px 14px;cursor:pointer;min-height:44px}
button.primary{background:var(--accent);border-color:var(--accent);color:#fff;font-weight:600}
@media (prefers-color-scheme:dark){:root:not([data-theme=light]) button.primary{color:#141218}}
button:focus-visible{outline:2px solid var(--accent);outline-offset:2px}
.card{background:var(--card);border:1px solid var(--line);border-radius:14px;padding:16px;margin-bottom:14px}
.status{display:inline-block;font-weight:700;border-radius:999px;padding:4px 12px;font-size:14px}
.status.needs_review{background:var(--errbg);color:var(--err)}
.status.auto_approved{background:var(--okbg);color:var(--ok)}
.kpis{display:grid;grid-template-columns:repeat(3,1fr);gap:10px;margin-top:12px}
.kpi b{display:block;font-size:20px;font-variant-numeric:tabular-nums}
.kpi span{color:var(--muted);font-size:13px}
ul.findings{list-style:none;margin:0;padding:0;display:grid;gap:8px}
ul.findings li{border-radius:10px;padding:10px 12px;font-size:14px}
li.error{background:var(--errbg);color:var(--err)}
li.warning{background:var(--warnbg);color:var(--warn)}
li.info{background:var(--infobg);color:var(--info)}
li code{font-weight:700;font-size:12px;display:block;margin-bottom:2px;letter-spacing:.02em}
table{width:100%;border-collapse:collapse;font-size:14px;font-variant-numeric:tabular-nums}
td,th{padding:6px 4px;border-bottom:1px solid var(--line);text-align:left;vertical-align:top}
td.n,th.n{text-align:right}
.muted{color:var(--muted);font-size:13px}
h2{font-size:16px;margin:0 0 10px}
.redacted{font-family:ui-monospace,Menlo,monospace;font-size:13px;word-break:break-word}
@media (max-width:480px){.kpis{grid-template-columns:1fr 1fr}.kpi b{font-size:18px}}
</style>
</head>
<body>
<main>
<h1>Edge Auditor</h1>
<p class="lede">Australian GST and BAS guardrails that run before anything reaches the ledger. Pick a sample invoice and see what the engine approves, and what it holds for a person to check.</p>
<div class="buttons">
  <button class="primary" data-sample="messy">Load messy sample invoice</button>
  <button data-sample="docket">Supermarket docket</button>
  <button data-sample="clean">Clean tax invoice</button>
</div>
<div id="out" aria-live="polite"></div>
<p class="muted">Demo only: built-in samples run through the real rules engine and arithmetic checks. Nothing is stored, and no AI model or register is called. Estimates, not tax advice. Edge Auditor is independent and is not endorsed by the ATO or the Australian Government.</p>
</main>
<script>
const $ = (s) => document.querySelector(s);
const money = (c) => (c < 0 ? "-$" : "$") + (Math.abs(c) / 100).toLocaleString("en-AU", { minimumFractionDigits: 2, maximumFractionDigits: 2 });
const esc = (s) => String(s).replace(/[&<>"']/g, (ch) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[ch]);
const order = { error: 0, warning: 1, info: 2 };
async function load(id) {
  $("#out").innerHTML = '<div class="card muted">Auditing…</div>';
  try {
    const res = await fetch("/demo/audit", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ sample: id }) });
    if (!res.ok) throw new Error(res.status === 429 ? "Too many tries, wait a minute." : "Demo unavailable.");
    render(await res.json());
  } catch (e) {
    $("#out").innerHTML = '<div class="card">' + esc(e.message) + "</div>";
  }
}
function render(r) {
  const d = r.document;
  const held = r.totals.gstCents - r.totals.creditClaimableCents;
  const f = [...r.findings].sort((a, b) => order[a.severity] - order[b.severity]);
  const docFigures = [["Subtotal", d.statedSubtotalCents], ["GST", d.statedGstCents ?? (d.taxInvoice && d.taxInvoice.gstShownCents)], ["Total", d.statedTotalCents]].filter((x) => x[1] !== undefined && x[1] !== null);
  $("#out").innerHTML =
    '<div class="card"><span class="status ' + r.status + '">' + (r.status === "needs_review" ? "Held for review" : "Auto-approved") + "</span>" +
    '<h2 style="margin-top:10px">' + esc(r.sample.title) + "</h2><p class=\\"muted\\" style=\\"margin:0\\">" + esc(r.sample.blurb) + "</p>" +
    '<div class="kpis"><div class="kpi"><b>' + money(r.totals.inclCents) + '</b><span>lines total</span></div>' +
    '<div class="kpi"><b>' + money(r.totals.creditClaimableCents) + '</b><span>GST credit claimed</span></div>' +
    '<div class="kpi"><b>' + money(held > 0 ? held : 0) + '</b><span>GST credit held</span></div>' +
    (r.withholding.required ? '<div class="kpi"><b>' + money(r.withholding.amountCents) + '</b><span>withhold (no valid ABN)</span></div>' : "") +
    "</div></div>" +
    '<div class="card"><h2>What the engine found</h2><ul class="findings">' +
    (f.length ? f.map((x) => '<li class="' + x.severity + '"><code>' + esc(x.code) + "</code>" + esc(x.message) + "</li>").join("") : '<li class="info">No issues.</li>') +
    "</ul></div>" +
    '<div class="card"><h2>The document</h2><p style="margin:0 0 8px"><b>' + esc(d.counterparty.name) + "</b> · ABN " + esc(d.counterparty.abn || "none") + (d.counterparty.invoiceNumber ? " · " + esc(d.counterparty.invoiceNumber) : "") + " · " + esc(d.date) + "</p>" +
    "<table><thead><tr><th>Line</th><th class=n>Amount</th><th class=n>GST</th><th class=n>Credit</th></tr></thead><tbody>" +
    r.lines.map((l) => "<tr><td>" + esc(l.description) + '<div class="muted">' + esc(l.reason) + '</div></td><td class=n>' + money(l.inclCents) + "</td><td class=n>" + money(l.gstCents) + "</td><td class=n>" + money(l.creditClaimableCents) + "</td></tr>").join("") +
    "</tbody></table>" +
    (docFigures.length ? '<p class="muted" style="margin:10px 0 0">Printed on the document: ' + docFigures.map((x) => x[0] + " " + money(x[1])).join(" · ") + "</p>" : "") +
    "</div>" +
    '<div class="card"><h2>What an AI model or a log would see</h2><p class="redacted" style="margin:0">' + esc(r.redactedDescription) + '</p><p class="muted" style="margin:8px 0 0">Bank details and TFNs are scrubbed inside the Worker before any model call or log line.</p></div>';
}
document.querySelectorAll("[data-sample]").forEach((b) => b.addEventListener("click", () => load(b.dataset.sample)));
if (location.hash === "#messy") load("messy");
</script>
</body>
</html>`;
