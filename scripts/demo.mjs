// Live demo: sends sample transactions to a deployed Edge Auditor, then shows
// how each was handled, the BAS for the period and the audit-chain check.
//
//   EDGE_AUDITOR_URL=https://<your-worker>.workers.dev EDGE_AUDITOR_KEY=eak_... node scripts/demo.mjs
//
// Nothing secret lives in this file: the URL and API key come from the environment.

const BASE = process.env.EDGE_AUDITOR_URL?.replace(/\/$/, "");
const KEY = process.env.EDGE_AUDITOR_KEY;
if (!BASE || !KEY) {
  console.error("Set EDGE_AUDITOR_URL and EDGE_AUDITOR_KEY first.");
  process.exit(1);
}
const H = { Authorization: `Bearer ${KEY}`, "Content-Type": "application/json" };
const ABN = "51824753556"; // a valid test ABN (passes the ATO checksum)
const RUN = `demo-${Date.now().toString(36)}`;
const DATE = "2026-11-12";
const money = (c) => `$${(c / 100).toLocaleString("en-AU", { minimumFractionDigits: 2 })}`;

const invoice = (seller, gstCents) => ({
  labelledTaxInvoice: true, sellerName: seller, sellerAbn: ABN, issueDate: DATE,
  itemsDescribed: true, gstShownCents: gstCents, taxableExtentShown: true, buyerName: "Demo Pty Ltd",
});
const tx = (key, kind, name, abn, lines, extra = {}) => ({
  idempotencyKey: `${RUN}-${key}`, kind, date: DATE, currency: "AUD",
  counterparty: { name, ...(abn ? { abn } : {}), invoiceNumber: `${RUN}-${key}` }, lines, ...extra,
});

const samples = [
  ["Office supplies with a tax invoice", tx("supplies", "purchase", "Officeworks", ABN, [{ description: "Printer paper", amountCents: 110_000, gstTreatment: "taxable" }], { taxInvoice: invoice("Officeworks", 10_000) })],
  ["Consulting sale", tx("sale", "sale", "Client A", ABN, [{ description: "Consulting", amountCents: 220_000, gstTreatment: "taxable" }])],
  ["Contractor with no ABN", tx("noabn", "purchase", "Joe Contractor", null, [{ description: "Labour", amountCents: 100_000, gstTreatment: "out_of_scope" }], { amountsIncludeGst: false, paidDate: DATE })],
  ["Client dinner (entertainment)", tx("dinner", "purchase", "Rockpool", ABN, [{ description: "Client dinner", amountCents: 33_000, gstTreatment: "taxable", category: "entertainment" }], { taxInvoice: invoice("Rockpool", 3_000) })],
  ["$88,000 company car", tx("car", "purchase", "Dealer", ABN, [{ description: "Sedan", amountCents: 8_800_000, gstTreatment: "taxable", category: "motor_vehicle" }], { taxInvoice: invoice("Dealer", 800_000) })],
  ["Coffee beans, no GST treatment given (AI)", tx("coffee", "purchase", "Campos Coffee", ABN, [{ description: "Roasted coffee beans 1kg", amountCents: 4_400 }])],
  ["Payroll", { idempotencyKey: `${RUN}-pay`, kind: "payroll", date: DATE, currency: "AUD", counterparty: { name: "Jane Citizen" }, payroll: { employeeId: "emp-1", payday: DATE, grossCents: 500_000, withheldCents: 100_000, oteCents: 500_000 } }],
];

console.log(`Edge Auditor demo against ${BASE}\n`);
const sent = [];
for (const [label, body] of samples) {
  const r = await fetch(`${BASE}/v1/transactions`, { method: "POST", headers: H, body: JSON.stringify(body) });
  const j = await r.json();
  console.log(`  ${r.status} ${j.status ?? j.error}  ${label}`);
  if (j.id) sent.push([label, j.id]);
}
const again = await fetch(`${BASE}/v1/transactions`, { method: "POST", headers: H, body: JSON.stringify(samples[0][1]) });
console.log(`  ${again.status} ${(await again.json()).status}  same purchase sent again (idempotent)`);
const noKey = await fetch(`${BASE}/v1/transactions`, { method: "POST", headers: { "Content-Type": "application/json" }, body: "{}" });
console.log(`  ${noKey.status}        request without an API key`);

console.log("\nProcessing on the queue...");
const results = new Map();
for (let i = 0; i < 30 && results.size < sent.length; i++) {
  await new Promise((r) => setTimeout(r, 2000));
  for (const [label, id] of sent) {
    if (results.has(label)) continue;
    const r = await (await fetch(`${BASE}/v1/transactions/${id}`, { headers: H })).json();
    if (r.status !== "pending") results.set(label, r);
  }
}

console.log("\nHow each was handled:");
for (const [label] of sent) {
  const r = results.get(label);
  if (!r) { console.log(`\n  ${label}: still pending`); continue; }
  const b = r.evaluation?.bas ?? {};
  const shown = Object.entries(b).filter(([, v]) => v !== 0).map(([k, v]) => `${k.toUpperCase()} ${money(v)}`).join(", ");
  const how = r.ai?.tier === "deterministic" ? "rules" : `AI (${r.ai?.model?.split("/").pop()})`;
  console.log(`\n  ${label}`);
  console.log(`    ${r.status}${r.needsReview ? " - held for human review" : ""}; classified by ${how}`);
  if (shown) console.log(`    BAS: ${shown}`);
  for (const f of r.findings ?? []) console.log(`    ${f.severity}: ${f.message}`);
}

const bas = await (await fetch(`${BASE}/v1/bas?from=2026-10-01&to=2026-12-31`, { headers: H })).json();
console.log(`\nBAS for Oct-Dec 2026 (all transactions on this tenant), due ${bas.dueDate}:`);
console.log("  " + Object.entries(bas.labels ?? {}).map(([k, v]) => `${k} $${v.toLocaleString("en-AU")}`).join("  "));
for (const w of bas.warnings ?? []) console.log(`  warning: ${w}`);

const v = await (await fetch(`${BASE}/v1/audit/verify`, { headers: H })).json();
console.log(`\nAudit chain: ${v.ok ? "intact" : `BROKEN at record ${v.firstBadSeq}`} (${v.checked} records checked)`);
