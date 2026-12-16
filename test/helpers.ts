// In-memory stand-ins for Cloudflare bindings, so the real SQL migration and
// the real pipeline run under Vitest. D1 is backed by node:sqlite.

import { readFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import type { Env } from "../src/env";
import type { QueueMessage } from "../src/pipeline";
import type { TransactionInput } from "../src/schemas";

type Row = Record<string, unknown>;

class FakeStatement {
  constructor(private db: DatabaseSync, private sql: string, private params: unknown[] = []) {}
  bind(...params: unknown[]): FakeStatement {
    return new FakeStatement(this.db, this.sql, params.map((p) => (p === undefined ? null : p)));
  }
  async first<T = Row>(): Promise<T | null> {
    return (this.db.prepare(this.sql).get(...(this.params as never[])) as T | undefined) ?? null;
  }
  async all<T = Row>(): Promise<{ results: T[] }> {
    return { results: this.db.prepare(this.sql).all(...(this.params as never[])) as T[] };
  }
  async run(): Promise<{ success: true }> {
    this.db.prepare(this.sql).run(...(this.params as never[]));
    return { success: true };
  }
  runSync(): void {
    this.db.prepare(this.sql).run(...(this.params as never[]));
  }
}

export function fakeD1(): D1Database {
  const db = new DatabaseSync(":memory:");
  for (const file of ["0001_init.sql", "0002_meal_entertainment_method.sql", "0003_duplicate_fingerprint.sql"]) {
    db.exec(readFileSync(new URL(`../migrations/${file}`, import.meta.url), "utf8"));
  }
  const d1 = {
    raw: db,
    prepare: (sql: string) => new FakeStatement(db, sql),
    // Like D1: the whole batch is one transaction.
    async batch(stmts: FakeStatement[]) {
      db.exec("BEGIN");
      try {
        for (const s of stmts) s.runSync();
        db.exec("COMMIT");
      } catch (err) {
        db.exec("ROLLBACK");
        throw err;
      }
      return stmts.map(() => ({ success: true }));
    },
  };
  return d1 as unknown as D1Database;
}

export function fakeR2() {
  const store = new Map<string, string>();
  const bucket = {
    store,
    async put(key: string, body: string) {
      store.set(key, body);
      return {};
    },
    async get(key: string) {
      const v = store.get(key);
      return v === undefined ? null : { text: async () => v };
    },
    async head(key: string) {
      return store.has(key) ? {} : null;
    },
  };
  return bucket as unknown as R2Bucket & { store: Map<string, string> };
}

export function fakeKV() {
  const store = new Map<string, string>();
  return {
    store,
    async get(key: string, type?: string) {
      const v = store.get(key);
      if (v === undefined) return null;
      return type === "json" ? JSON.parse(v) : v;
    },
    async put(key: string, value: string) {
      store.set(key, value);
    },
  } as unknown as KVNamespace & { store: Map<string, string> };
}

export function fakeQueue() {
  const sent: QueueMessage[] = [];
  return {
    sent,
    async send(m: QueueMessage) {
      sent.push(structuredClone(m));
    },
    async sendBatch(ms: Array<{ body: QueueMessage }>) {
      for (const m of ms) sent.push(structuredClone(m.body));
    },
  } as unknown as Queue<QueueMessage> & { sent: QueueMessage[] };
}

export function fakeEnv(overrides: Partial<Env> = {}) {
  const env = {
    DB: fakeD1(),
    CACHE: fakeKV(),
    AUDIT: fakeR2(),
    INGEST: fakeQueue(),
    AI: { run: async () => ({ response: "not json" }) } as unknown as Ai,
    RATE_LIMITER: { limit: async () => ({ success: true }) } as unknown as RateLimit,
    WEBHOOK_MASTER_KEY: "test-master-key",
    // Unit tests never reach the real ABN Lookup site.
    ABR_PUBLIC_LOOKUP: "off",
    ...overrides,
  };
  return env as Env & { INGEST: Queue<QueueMessage> & { sent: QueueMessage[] }; AUDIT: R2Bucket & { store: Map<string, string> } };
}

export async function seedTenant(env: Env, id = "acme", fields: Partial<Record<string, unknown>> = {}) {
  const row = {
    id, name: "Acme Pty Ltd", entity_type: "standard", gst_registered: 1, accounting_basis: "accruals",
    bas_frequency: "quarterly", simpler_bas: 0, agent_lodged: 0, rounding_method: "invoice",
    gst_turnover_cents: 50_000_000, aggregated_turnover_cents: 50_000_000, state_holidays: "[]", created_at: "2026-07-01T00:00:00Z",
    ...fields,
  };
  const cols = Object.keys(row);
  await env.DB.prepare(`INSERT INTO tenants (${cols.join(",")}) VALUES (${cols.map(() => "?").join(",")})`).bind(...Object.values(row)).run();
}

/** Registers an API key and returns the bearer token. */
export async function seedKey(env: Env, tenantId = "acme"): Promise<string> {
  const keyId = "0123456789abcdef";
  const secret = "s".repeat(40);
  const hash = Array.from(new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(secret))))
    .map((b) => b.toString(16).padStart(2, "0"))
    .join("");
  await env.DB.prepare("INSERT INTO api_keys (key_id, tenant_id, secret_hash, created_at) VALUES (?,?,?,?)").bind(keyId, tenantId, hash, "2026-07-01").run();
  return `eak_${keyId}_${secret}`;
}

export const VALID_ABN = "51824753556";

/** A compliant $1,100 purchase; `overrides` may be partial or loosely typed (tests also feed invalid data). */
export function purchase(overrides: Record<string, unknown> = {}): TransactionInput {
  return {
    idempotencyKey: "purchase-0001",
    kind: "purchase",
    date: "2026-08-14",
    paidDate: "2026-08-20",
    description: "office supplies",
    currency: "AUD",
    amountsIncludeGst: true,
    adjustment: false,
    counterparty: { name: "Officeworks", abn: VALID_ABN, invoiceNumber: "INV-100", statementBySupplier: false },
    lines: [{ description: "printer paper", amountCents: 110_000, gstTreatment: "taxable", category: "general", businessUsePercent: 100 }],
    taxInvoice: {
      labelledTaxInvoice: true, sellerName: "Officeworks", sellerAbn: VALID_ABN, issueDate: "2026-08-14",
      itemsDescribed: true, gstShownCents: 10_000, taxableExtentShown: true, buyerName: "Acme Pty Ltd",
    },
    fbtApplies: false,
    ...overrides,
  } as TransactionInput;
}
