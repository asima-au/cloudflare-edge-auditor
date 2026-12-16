// End to end: HTTP ingest → queue → consumer → D1 + R2 → BAS and audit verification,
// against the real migration (SQLite) and in-memory bindings.

import { describe, expect, it } from "vitest";
import worker from "../src/index";
import { processMessage } from "../src/pipeline";
import type { AiDeps } from "../src/ai-auditor";
import { signWebhook } from "../src/security";
import { fakeEnv, purchase, seedKey, seedTenant } from "./helpers";

const ctx = { waitUntil: (p: Promise<unknown>) => void p.catch(() => {}), passThroughOnException() {} } as unknown as ExecutionContext;
const noAi: AiDeps = { cheap: async () => "", top: async () => "", cheapModel: "c", topModel: "t" };

async function setup() {
  const env = fakeEnv();
  await seedTenant(env);
  const key = await seedKey(env);
  const call = (path: string, init: RequestInit = {}) =>
    worker.fetch(new Request(`https://auditor.test${path}`, { ...init, headers: { Authorization: `Bearer ${key}`, "Content-Type": "application/json", ...(init.headers ?? {}) } }), env, ctx);
  const drain = async () => {
    const msgs = env.INGEST.sent.splice(0);
    for (const m of msgs) await processMessage(m, env, noAi, "2026-12-07");
  };
  return { env, call, drain };
}

describe("ingestion API", () => {
  it("accepts with 202, processes, and serves the result", async () => {
    const { env, call, drain } = await setup();
    const res = await call("/v1/transactions", { method: "POST", body: JSON.stringify(purchase()) });
    expect(res.status).toBe(202);
    const { id } = (await res.json()) as { id: string };
    expect(env.INGEST.sent).toHaveLength(1);

    expect(((await (await call(`/v1/transactions/${id}`)).json()) as { status: string }).status).toBe("pending");
    await drain();
    const tx = (await (await call(`/v1/transactions/${id}`)).json()) as { status: string; evaluation: { totals: { creditClaimableCents: number } }; journal: unknown[] };
    expect(tx.status).toBe("processed");
    expect(tx.evaluation.totals.creditClaimableCents).toBe(10_000);
    expect(tx.journal.length).toBeGreaterThanOrEqual(3);
  });

  it("is idempotent: same key + same body → duplicate; different body → 409", async () => {
    const { env, call, drain } = await setup();
    const body = JSON.stringify(purchase());
    expect((await call("/v1/transactions", { method: "POST", body })).status).toBe(202);
    expect((await call("/v1/transactions", { method: "POST", body })).status).toBe(200);
    expect((await call("/v1/transactions", { method: "POST", body: JSON.stringify(purchase({ description: "changed" })) })).status).toBe(409);
    expect(env.INGEST.sent).toHaveLength(1);
    await drain();
  });

  it("dedupes in the consumer even when the KV fast path misses (redelivery / race)", async () => {
    const { env, call } = await setup();
    await call("/v1/transactions", { method: "POST", body: JSON.stringify(purchase()) });
    const [msg] = env.INGEST.sent;
    expect(await processMessage(msg!, env, noAi, "2026-12-07")).toBe("processed");
    expect(await processMessage(msg!, env, noAi, "2026-12-07")).toBe("duplicate");
    const n = await env.DB.prepare("SELECT COUNT(*) n FROM transactions").first<{ n: number }>();
    expect(n!.n).toBe(1);
  });

  it("rejects bad input, bad keys, and other tenants' rows", async () => {
    const { env, call, drain } = await setup();
    const bad = await call("/v1/transactions", { method: "POST", body: JSON.stringify({ ...purchase(), lines: [{ description: "x", amountCents: 10.5 }] }) });
    expect(bad.status).toBe(422);
    const noKey = await worker.fetch(new Request("https://auditor.test/v1/bas?from=2026-07-01&to=2026-09-30"), env, ctx);
    expect(noKey.status).toBe(401);

    const res = await call("/v1/transactions", { method: "POST", body: JSON.stringify(purchase()) });
    const { id } = (await res.json()) as { id: string };
    await drain();
    // A second tenant cannot read the first tenant's transaction.
    await seedTenant(env, "other");
    const otherKey = "eak_fedcba9876543210_" + "t".repeat(40);
    const hash = Array.from(new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode("t".repeat(40))))).map((b) => b.toString(16).padStart(2, "0")).join("");
    await env.DB.prepare("INSERT INTO api_keys (key_id, tenant_id, secret_hash, created_at) VALUES (?,?,?,?)").bind("fedcba9876543210", "other", hash, "x").run();
    const other = await worker.fetch(new Request(`https://auditor.test/v1/transactions/${id}`, { headers: { Authorization: `Bearer ${otherKey}` } }), env, ctx);
    expect(((await other.json()) as { status: string }).status).toBe("pending"); // not found for this tenant
  });

  it("flags a duplicate supplier invoice", async () => {
    const { env, call, drain } = await setup();
    await call("/v1/transactions", { method: "POST", body: JSON.stringify(purchase()) });
    const r2 = await call("/v1/transactions", { method: "POST", body: JSON.stringify(purchase({ idempotencyKey: "purchase-0002" })) });
    const { id } = (await r2.json()) as { id: string };
    await drain();
    const tx = (await (await call(`/v1/transactions/${id}`)).json()) as { needsReview: boolean; findings: Array<{ code: string }> };
    expect(tx.needsReview).toBe(true);
    // Same supplier, invoice number, date and total: suspected duplicate, held from the ledger.
    expect(tx.findings.map((f) => f.code)).toContain("DUPLICATE_SUSPECTED");
  });

  it("produces a BAS and a verifiable audit chain", async () => {
    const { env, call, drain } = await setup();
    await call("/v1/transactions", { method: "POST", body: JSON.stringify(purchase()) });
    await call("/v1/transactions", {
      method: "POST",
      body: JSON.stringify({ ...purchase({ idempotencyKey: "sale-0001", taxInvoice: undefined }), kind: "sale", counterparty: { name: "Client Co" }, lines: [{ description: "consulting", amountCents: 330_000, gstTreatment: "taxable" }] }),
    });
    await call("/v1/transactions", {
      method: "POST",
      body: JSON.stringify({ idempotencyKey: "pay-0001", kind: "payroll", date: "2026-08-14", currency: "AUD", counterparty: { name: "Jane" }, payroll: { employeeId: "e1", payday: "2026-08-14", grossCents: 500_000, withheldCents: 100_000, oteCents: 500_000 } }),
    });
    // Unpaid no-ABN purchase: withholding is due at payment, so it is not in W4 yet, but the BAS says so.
    await call("/v1/transactions", {
      method: "POST",
      body: JSON.stringify(purchase({ idempotencyKey: "noabn-0001", paidDate: undefined, taxInvoice: undefined, amountsIncludeGst: false, counterparty: { name: "Joe Contractor" }, lines: [{ description: "labour", amountCents: 100_000, gstTreatment: "out_of_scope" }] })),
    });
    await drain();

    const bas = (await (await call("/v1/bas?from=2026-07-01&to=2026-09-30")).json()) as Record<string, unknown>;
    expect(bas.warnings).toEqual([
      "1 transaction(s) in this period need review before lodging",
      "1 unpaid purchase(s) need no-ABN withholding; W4 includes them once a paid date is recorded",
    ]);
    expect(bas).toMatchObject({
      form: "full",
      basis: "accruals",
      dueDate: "2026-10-28",
      labels: { G1: 3_300, G11: 1_100, "1A": 300, "1B": 100, W1: 5_000, W2: 1_000, W4: 0 },
      netGst: { cents: 20_000, payable: true },
    });

    const v = (await (await call("/v1/audit/verify")).json()) as { ok: boolean; checked: number };
    expect(v).toEqual({ ok: true, checked: 4, firstBadSeq: null, reason: null });

    // Tamper with one stored record: verification must catch it.
    const [k] = [...env.AUDIT.store.keys()].sort();
    env.AUDIT.store.set(k!, env.AUDIT.store.get(k!)!.replace("110000", "100000"));
    const v2 = (await (await call("/v1/audit/verify")).json()) as { ok: boolean; firstBadSeq: number };
    expect(v2).toMatchObject({ ok: false, firstBadSeq: 1 });
  });

  it("refuses edits to processed records at the database level", async () => {
    const { env, call, drain } = await setup();
    await call("/v1/transactions", { method: "POST", body: JSON.stringify(purchase()) });
    await drain();
    await expect(env.DB.prepare("UPDATE transactions SET gst_cents = 0").run()).rejects.toThrow(/immutable/);
    await expect(env.DB.prepare("DELETE FROM audit_log").run()).rejects.toThrow(/append-only/);
  });

  it("accepts a correctly signed webhook and refuses a forged or replayed one", async () => {
    const { env } = await setup();
    const body = JSON.stringify(purchase({ idempotencyKey: "hook-0001" }));
    const now = Math.floor(Date.now() / 1000);
    const sig = await signWebhook("test-master-key", "acme", body, now);
    const send = (signature: string) =>
      worker.fetch(new Request("https://auditor.test/v1/webhooks/transactions", { method: "POST", body, headers: { "X-Edge-Auditor-Tenant": "acme", "X-Edge-Auditor-Signature": signature } }), env, ctx);
    expect((await send(sig)).status).toBe(202);
    expect((await send(sig)).status).toBe(401); // replay
    expect((await send(sig.replace(/.$/, (c) => (c === "0" ? "1" : "0")))).status).toBe(401);
  });
});
