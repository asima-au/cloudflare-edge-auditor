// Cloudflare Edge Auditor: HTTP API + queue consumers.
//
// Hot path (POST /v1/transactions): authenticate → rate limit → validate →
// enqueue → 202. No D1 write and no AI call happens before the response; the
// queue makes the message durable before `send` resolves.

import { CHEAP_MODEL, TOP_FALLBACK_MODEL, openRouterCall, workersAiCall, type AiDeps } from "./ai-auditor";
import { verifyChain } from "./audit-trail";
import { canonicalJson, deterministicId, sha256Hex } from "./crypto";
import type { Env } from "./env";
import { wholeDollars } from "./money";
import { PermanentError, backoffSeconds, processMessage, type QueueMessage } from "./pipeline";
import { RateLimitedError } from "./ai-auditor";
import { safeLog } from "./redact";
import { LANDING_HTML, runDemo } from "./demo";
import { basDueDate, basObligations } from "./rules-engine";
import { basQuerySchema, batchSchema, formatZodError, transactionSchema } from "./schemas";
import { authenticate, verifyWebhook, withinRateLimit } from "./security";
import { financialYearOf } from "./tax-tables";

export type { QueueMessage } from "./pipeline";

const MAX_BODY_BYTES = 64 * 1024;
/** Queue attempts that wait out a model's rate limit before falling back to review (max_retries is 6). */
const RATE_LIMIT_RETRY_ATTEMPTS = 4;
const MAX_BATCH_BODY_BYTES = 1024 * 1024;
const IDEMPOTENCY_TTL_SECONDS = 86_400;

export default {
  async fetch(request: Request, env: Env, ctx: ExecutionContext): Promise<Response> {
    try {
      return await route(request, env, ctx);
    } catch (err) {
      if (err instanceof HttpError) return json({ error: err.message, ...(err.details ? { details: err.details } : {}) }, err.status);
      console.error(safeLog({ level: "error", msg: "unhandled", error: err instanceof Error ? err.message : String(err) }));
      return json({ error: "internal error" }, 500);
    }
  },

  async queue(batch: MessageBatch<QueueMessage>, env: Env): Promise<void> {
    if (batch.queue.endsWith("-dlq")) return deadLetters(batch, env);
    const ai = aiDeps(env);
    const today = sydneyToday();
    await Promise.all(
      batch.messages.map(async (m) => {
        try {
          // On late attempts a rate-limited model no longer delays the transaction: it gets the
          // conservative default and goes to review instead of the dead-letter queue.
          const outcome = await processMessage(m.body, env, { ...ai, retryOnRateLimit: m.attempts < RATE_LIMIT_RETRY_ATTEMPTS }, today);
          console.log(safeLog({ level: "info", msg: "processed", tx: m.body.txId, tenant: m.body.tenantId, outcome, attempts: m.attempts }));
          m.ack();
        } catch (err) {
          const message = err instanceof Error ? err.message : String(err);
          if (err instanceof PermanentError) {
            await recordDeadLetter(env, m.body, message, m.attempts);
            m.ack();
          } else {
            // Exponential backoff with jitter; a model's Retry-After is honoured when it is longer.
            const retryAfter = err instanceof RateLimitedError ? (err.retryAfterSeconds ?? 0) : 0;
            const delaySeconds = Math.min(900, Math.max(backoffSeconds(m.attempts), retryAfter));
            console.warn(safeLog({ level: "warn", msg: err instanceof RateLimitedError ? "rate limited, retrying" : "retrying", tx: m.body.txId, attempts: m.attempts, delaySeconds, error: message }));
            m.retry({ delaySeconds });
          }
        }
      }),
    );
  },
} satisfies ExportedHandler<Env, QueueMessage>;

// ───────────────────────────── Routing ─────────────────────────────

class HttpError extends Error {
  constructor(public status: number, message: string, public details?: unknown) {
    super(message);
  }
}

async function route(request: Request, env: Env, ctx: ExecutionContext): Promise<Response> {
  const url = new URL(request.url);
  const { pathname } = url;

  if (pathname === "/health") return json({ ok: true }, 200);

  // Public demo: built-in samples only, nothing stored, no model or register calls.
  if (pathname === "/" && request.method === "GET") {
    return new Response(LANDING_HTML, {
      headers: {
        "Content-Type": "text/html; charset=utf-8",
        "Cache-Control": "public, max-age=300",
        "Content-Security-Policy": "default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; connect-src 'self'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'",
        "X-Content-Type-Options": "nosniff",
        "Referrer-Policy": "no-referrer",
      },
    });
  }
  if (pathname === "/demo/audit") {
    if (request.method !== "POST") throw new HttpError(405, "use POST");
    const ip = request.headers.get("CF-Connecting-IP") ?? "unknown";
    if (!(await withinRateLimit(env, `demo:${ip}`))) throw new HttpError(429, "rate limit exceeded");
    const body = parseJson(await readBody(request, 1024)) as { sample?: unknown };
    const result = typeof body?.sample === "string" ? runDemo(body.sample, Boolean(env.ABR_GUID)) : null;
    if (!result) throw new HttpError(404, "unknown sample");
    return json(result, 200);
  }

  if (pathname === "/v1/webhooks/transactions") {
    if (request.method !== "POST") throw new HttpError(405, "use POST");
    const raw = await readBody(request, MAX_BODY_BYTES);
    const check = await verifyWebhook(env, request.headers, raw, Math.floor(Date.now() / 1000));
    if (!check.ok) throw new HttpError(401, check.reason);
    if (!(await withinRateLimit(env, check.tenantId))) throw new HttpError(429, "rate limit exceeded");
    return ingestOne(env, ctx, check.tenantId, parseJson(raw), request.headers.get("Idempotency-Key"));
  }

  if (!pathname.startsWith("/v1/")) throw new HttpError(404, "not found");
  const principal = await authenticate(request, env);
  if (!principal) throw new HttpError(401, "invalid or missing API key");
  if (!(await withinRateLimit(env, principal.tenantId))) throw new HttpError(429, "rate limit exceeded");
  const tenantId = principal.tenantId;

  if (pathname === "/v1/transactions" && request.method === "POST") {
    const raw = await readBody(request, MAX_BODY_BYTES);
    return ingestOne(env, ctx, tenantId, parseJson(raw), request.headers.get("Idempotency-Key"));
  }
  if (pathname === "/v1/transactions/batch" && request.method === "POST") {
    return ingestBatch(env, ctx, tenantId, parseJson(await readBody(request, MAX_BATCH_BODY_BYTES)));
  }
  const txMatch = /^\/v1\/transactions\/([0-9a-f-]{36})$/.exec(pathname);
  if (txMatch && request.method === "GET") return getTransaction(env, tenantId, txMatch[1]!);
  if (pathname === "/v1/review" && request.method === "GET") return getReviewQueue(env, tenantId, url);
  if (pathname === "/v1/bas" && request.method === "GET") return getBas(env, tenantId, url);
  if (pathname === "/v1/obligations" && request.method === "GET") return getObligations(env, tenantId);
  if (pathname === "/v1/audit/verify" && request.method === "GET") {
    const from = Math.max(1, Number(url.searchParams.get("from") ?? "1") || 1);
    const limit = Math.min(1000, Math.max(1, Number(url.searchParams.get("limit") ?? "500") || 500));
    return json(await verifyChain(env.DB, env.AUDIT, tenantId, from, limit), 200);
  }
  throw new HttpError(404, "not found");
}

// ───────────────────────────── Ingestion ─────────────────────────────

async function prepare(tenantId: string, body: unknown, headerKey: string | null): Promise<QueueMessage> {
  const parsed = transactionSchema.safeParse(body);
  if (!parsed.success) throw new HttpError(422, "invalid transaction", formatZodError(parsed.error));
  const tx = parsed.data;
  if (headerKey !== null && headerKey !== tx.idempotencyKey) throw new HttpError(422, "Idempotency-Key header does not match idempotencyKey in the body");
  try {
    financialYearOf(tx.date);
    if (tx.payroll) financialYearOf(tx.payroll.payday);
  } catch (err) {
    throw new HttpError(422, err instanceof Error ? err.message : "date outside supported financial years");
  }
  return {
    tenantId,
    txId: await deterministicId(`${tenantId}:${tx.idempotencyKey}`),
    idempotencyKey: tx.idempotencyKey,
    payloadHash: await sha256Hex(canonicalJson(tx)),
    receivedAt: new Date().toISOString(),
    tx,
  };
}

type FastPath = { state: "new" } | { state: "duplicate" } | { state: "conflict" };

/** KV fast path for retries. D1's unique (tenant, key) constraint is the real guarantee. */
async function idempotencyFastPath(env: Env, msg: QueueMessage): Promise<FastPath> {
  const seen = await env.CACHE.get(`idem:${msg.tenantId}:${msg.idempotencyKey}`);
  if (seen === null) return { state: "new" };
  return seen === msg.payloadHash ? { state: "duplicate" } : { state: "conflict" };
}

function rememberKey(env: Env, ctx: ExecutionContext, msg: QueueMessage): void {
  ctx.waitUntil(env.CACHE.put(`idem:${msg.tenantId}:${msg.idempotencyKey}`, msg.payloadHash, { expirationTtl: IDEMPOTENCY_TTL_SECONDS }));
}

async function ingestOne(env: Env, ctx: ExecutionContext, tenantId: string, body: unknown, headerKey: string | null): Promise<Response> {
  const msg = await prepare(tenantId, body, headerKey);
  const fast = await idempotencyFastPath(env, msg);
  if (fast.state === "conflict") throw new HttpError(409, "idempotencyKey was already used with a different payload");
  if (fast.state === "duplicate") return json({ id: msg.txId, status: "duplicate" }, 200, { Location: `/v1/transactions/${msg.txId}` });
  await env.INGEST.send(msg, { contentType: "json" });
  rememberKey(env, ctx, msg);
  return json({ id: msg.txId, status: "accepted" }, 202, { Location: `/v1/transactions/${msg.txId}` });
}

async function ingestBatch(env: Env, ctx: ExecutionContext, tenantId: string, body: unknown): Promise<Response> {
  const parsed = batchSchema.safeParse(body);
  if (!parsed.success) throw new HttpError(422, "body must be { transactions: [...] } with 1–100 items", formatZodError(parsed.error));
  const results: Array<{ index: number; id?: string; status: string; errors?: unknown }> = [];
  const toSend: QueueMessage[] = [];
  const keys = new Set<string>();
  for (const [index, item] of parsed.data.transactions.entries()) {
    try {
      const msg = await prepare(tenantId, item, null);
      if (keys.has(msg.idempotencyKey)) {
        results.push({ index, id: msg.txId, status: "duplicate_in_batch" });
        continue;
      }
      keys.add(msg.idempotencyKey);
      const fast = await idempotencyFastPath(env, msg);
      if (fast.state === "conflict") results.push({ index, id: msg.txId, status: "conflict" });
      else if (fast.state === "duplicate") results.push({ index, id: msg.txId, status: "duplicate" });
      else {
        toSend.push(msg);
        results.push({ index, id: msg.txId, status: "accepted" });
      }
    } catch (err) {
      results.push({ index, status: "rejected", errors: err instanceof HttpError ? (err.details ?? err.message) : "invalid" });
    }
  }
  // sendBatch takes at most 100 messages and 256 KB; the 1 MB body limit is split accordingly.
  for (const chunk of chunkBySize(toSend, 100, 240 * 1024)) {
    await env.INGEST.sendBatch(chunk.map((body) => ({ body, contentType: "json" as const })));
  }
  for (const m of toSend) rememberKey(env, ctx, m);
  return json({ results }, 207);
}

function chunkBySize(msgs: QueueMessage[], maxCount: number, maxBytes: number): QueueMessage[][] {
  const out: QueueMessage[][] = [];
  let cur: QueueMessage[] = [];
  let bytes = 0;
  for (const m of msgs) {
    const size = JSON.stringify(m).length + 64;
    if (cur.length && (cur.length >= maxCount || bytes + size > maxBytes)) {
      out.push(cur);
      cur = [];
      bytes = 0;
    }
    cur.push(m);
    bytes += size;
  }
  if (cur.length) out.push(cur);
  return out;
}

// ───────────────────────────── Reads ─────────────────────────────

async function getTransaction(env: Env, tenantId: string, id: string): Promise<Response> {
  // tenant_id in every WHERE clause: a key can only ever read its own tenant's rows.
  const row = await env.DB.prepare("SELECT id, status, needs_review, held, ai_tier, ai_model, record_json, received_at, processed_at FROM transactions WHERE tenant_id = ? AND id = ?")
    .bind(tenantId, id)
    .first<{ id: string; status: string; needs_review: number; held: number; ai_tier: string; ai_model: string | null; record_json: string; received_at: string; processed_at: string }>();
  if (row) {
    const record = JSON.parse(row.record_json) as Record<string, unknown>;
    return json({ id: row.id, status: row.status, needsReview: row.needs_review === 1, heldFromLedger: row.held === 1, supplier: record.supplier ?? null, ai: { tier: row.ai_tier, model: row.ai_model }, receivedAt: row.received_at, processedAt: row.processed_at, findings: record.findings, evaluation: record.evaluation, journal: record.journal, classification: record.classification }, 200);
  }
  const dead = await env.DB.prepare("SELECT error, created_at FROM dead_letters WHERE tenant_id = ? AND tx_id = ? ORDER BY created_at DESC LIMIT 1")
    .bind(tenantId, id)
    .first<{ error: string; created_at: string }>();
  if (dead) return json({ id, status: "failed", error: dead.error, failedAt: dead.created_at }, 200);
  return json({ id, status: "pending" }, 200);
}

/**
 * The needs-review queue: every transaction held back from auto-approval, newest first, with the
 * findings that held it and their exact discrepancies (`detail`).
 */
async function getReviewQueue(env: Env, tenantId: string, url: URL): Promise<Response> {
  const limit = Math.min(200, Math.max(1, Number(url.searchParams.get("limit") ?? "50") || 50));
  const { results } = await env.DB.prepare(
    `SELECT id, kind, tx_date, counterparty_name, invoice_number, total_incl_cents, held, record_json, received_at
       FROM transactions WHERE tenant_id = ? AND needs_review = 1 ORDER BY received_at DESC LIMIT ?`,
  )
    .bind(tenantId, limit)
    .all<{ id: string; kind: string; tx_date: string; counterparty_name: string; invoice_number: string | null; total_incl_cents: number; held: number; record_json: string; received_at: string }>();
  const items = results.map((r) => {
    const record = JSON.parse(r.record_json) as { findings?: Array<{ severity: string }> };
    return {
      id: r.id,
      status: "NEEDS_HUMAN_REVIEW",
      kind: r.kind,
      date: r.tx_date,
      counterparty: r.counterparty_name,
      invoiceNumber: r.invoice_number,
      totalInclCents: r.total_incl_cents,
      // Held: kept out of the ledger and the BAS entirely (a suspected duplicate).
      heldFromLedger: r.held === 1,
      receivedAt: r.received_at,
      reasons: (record.findings ?? []).filter((f) => f.severity !== "info"),
    };
  });
  return json({ count: items.length, items }, 200);
}

interface TenantSettings {
  accounting_basis: "cash" | "accruals";
  simpler_bas: number;
  bas_frequency: "monthly" | "quarterly";
  agent_lodged: number;
  gst_turnover_cents: number;
  state_holidays: string;
}

async function tenantSettings(env: Env, tenantId: string): Promise<TenantSettings> {
  const t = await env.DB.prepare("SELECT accounting_basis, simpler_bas, bas_frequency, agent_lodged, gst_turnover_cents, state_holidays FROM tenants WHERE id = ?")
    .bind(tenantId)
    .first<TenantSettings>();
  if (!t) throw new HttpError(404, "tenant not found");
  return t;
}

async function getBas(env: Env, tenantId: string, url: URL): Promise<Response> {
  const q = basQuerySchema.safeParse(Object.fromEntries(url.searchParams));
  if (!q.success) throw new HttpError(422, "invalid BAS query", formatZodError(q.error));
  const t = await tenantSettings(env, tenantId);
  const basis = q.data.basis ?? t.accounting_basis;
  const simpler = q.data.simpler !== undefined ? q.data.simpler === "true" : t.simpler_bas === 1;

  let fy;
  try {
    fy = financialYearOf(q.data.to);
  } catch (err) {
    throw new HttpError(422, err instanceof Error ? err.message : "unsupported period");
  }
  const obligations = basObligations(t.gst_turnover_cents, fy);
  if (basis === "cash" && !obligations.cashBasisAllowed) throw new HttpError(422, "cash accounting is not available at $10M or more GST turnover; use accruals");
  if (simpler && !obligations.simplerBasEligible) throw new HttpError(422, "Simpler BAS is only for GST turnover under $10M");

  // The column name is chosen from a fixed pair, never from input.
  const dateCol = basis === "cash" ? "cash_date" : "accrual_date";
  const g = await env.DB.prepare(
    `SELECT COALESCE(SUM(g1_cents),0) g1, COALESCE(SUM(g2_cents),0) g2, COALESCE(SUM(g3_cents),0) g3, COALESCE(SUM(g4_cents),0) g4,
            COALESCE(SUM(g10_cents),0) g10, COALESCE(SUM(g11_cents),0) g11, COALESCE(SUM(gst_1a_cents),0) a1, COALESCE(SUM(gst_1b_cents),0) b1,
            COUNT(*) n, COALESCE(SUM(needs_review),0) review
       FROM transactions WHERE tenant_id = ? AND kind != 'payroll' AND ${dateCol} BETWEEN ? AND ?`,
  )
    .bind(tenantId, q.data.from, q.data.to)
    .first<Record<string, number>>();
  // PAYG withholding is always reported when paid.
  const w = await env.DB.prepare(
    `SELECT COALESCE(SUM(w1_cents),0) w1, COALESCE(SUM(w2_cents),0) w2, COALESCE(SUM(w4_cents),0) w4, COALESCE(SUM(needs_review),0) review
       FROM transactions WHERE tenant_id = ? AND cash_date BETWEEN ? AND ?`,
  )
    .bind(tenantId, q.data.from, q.data.to)
    .first<Record<string, number>>();
  // No-ABN withholding is reported at W4 when the supplier is paid, so unpaid ones are not in W4 yet.
  const unpaidW4 = await env.DB.prepare(
    "SELECT COUNT(*) n FROM transactions WHERE tenant_id = ? AND w4_cents > 0 AND cash_date IS NULL AND accrual_date <= ?",
  )
    .bind(tenantId, q.data.to)
    .first<{ n: number }>();
  if (!g || !w || !unpaidW4) throw new Error("BAS query returned no row");

  const labels: Record<string, number> = simpler
    ? { G1: g.g1!, "1A": g.a1!, "1B": g.b1! }
    : { G1: g.g1!, G2: g.g2!, G3: g.g3!, G4: g.g4!, G10: g.g10!, G11: g.g11!, "1A": g.a1!, "1B": g.b1! };
  labels.W1 = w.w1!;
  labels.W2 = w.w2!;
  labels.W4 = w.w4!;

  let dueDate: string | null = null;
  try {
    dueDate = basDueDate(q.data.to, t.bas_frequency, t.agent_lodged === 1, new Set(JSON.parse(t.state_holidays || "[]") as string[]));
  } catch {
    dueDate = null; // not a standard BAS period, so no single due date applies
  }

  const review = Math.max(g.review!, w.review!);
  return json(
    {
      period: { from: q.data.from, to: q.data.to },
      basis,
      form: simpler ? "simpler" : "full",
      dueDate,
      // BAS amounts are reported in whole dollars, cents dropped.
      labels: Object.fromEntries(Object.entries(labels).map(([k, v]) => [k, wholeDollars(v)])),
      labelsCents: labels,
      netGst: { cents: g.a1! - g.b1!, dollars: wholeDollars(g.a1!) - wholeDollars(g.b1!), payable: g.a1! >= g.b1! },
      transactions: g.n,
      needsReview: review,
      warnings: [
        ...(review > 0 ? [`${review} transaction(s) in this period need review before lodging`] : []),
        ...(unpaidW4.n > 0
          ? [`${unpaidW4.n} unpaid purchase(s) need no-ABN withholding; W4 includes them once a paid date is recorded`]
          : []),
      ],
    },
    200,
  );
}

async function getObligations(env: Env, tenantId: string): Promise<Response> {
  const t = await tenantSettings(env, tenantId);
  const fy = financialYearOf(sydneyToday());
  return json({ financialYear: fy, ...basObligations(t.gst_turnover_cents, fy), current: { basis: t.accounting_basis, frequency: t.bas_frequency, simplerBas: t.simpler_bas === 1, agentLodged: t.agent_lodged === 1 } }, 200);
}

// ───────────────────────────── Dead letters ─────────────────────────────

async function recordDeadLetter(env: Env, msg: QueueMessage, error: string, attempts: number): Promise<void> {
  console.error(safeLog({ level: "error", msg: "dead letter", tx: msg.txId, tenant: msg.tenantId, attempts, error }));
  await env.DB.prepare("INSERT INTO dead_letters (tx_id, tenant_id, idempotency_key, error, attempts, payload_json, created_at) VALUES (?,?,?,?,?,?,?)")
    .bind(msg.txId, msg.tenantId, msg.idempotencyKey, error.slice(0, 2000), attempts, JSON.stringify(msg), new Date().toISOString())
    .run();
}

async function deadLetters(batch: MessageBatch<QueueMessage>, env: Env): Promise<void> {
  for (const m of batch.messages) {
    try {
      await recordDeadLetter(env, m.body, "retries exhausted", m.attempts);
      m.ack();
    } catch {
      m.retry({ delaySeconds: 60 });
    }
  }
}

// ───────────────────────────── Helpers ─────────────────────────────

function aiDeps(env: Env): AiDeps {
  const cheap = workersAiCall(env.AI);
  const useOpenRouter = Boolean(env.OPENROUTER_API_KEY && env.AI_TOP_MODEL);
  return {
    cheap,
    cheapModel: env.AI_CHEAP_MODEL ?? CHEAP_MODEL,
    top: useOpenRouter ? openRouterCall(env.OPENROUTER_API_KEY!) : cheap,
    topModel: useOpenRouter ? env.AI_TOP_MODEL! : (env.AI_TOP_FALLBACK_MODEL ?? TOP_FALLBACK_MODEL),
  };
}

/** Today's date in Sydney (the ATO's dates are Australian dates). */
export function sydneyToday(now = new Date()): string {
  return new Intl.DateTimeFormat("en-CA", { timeZone: "Australia/Sydney", year: "numeric", month: "2-digit", day: "2-digit" }).format(now);
}

async function readBody(request: Request, maxBytes: number): Promise<string> {
  const declared = Number(request.headers.get("Content-Length") ?? "0");
  if (declared > maxBytes) throw new HttpError(413, `body larger than ${maxBytes} bytes`);
  const buf = await request.arrayBuffer();
  if (buf.byteLength > maxBytes) throw new HttpError(413, `body larger than ${maxBytes} bytes`);
  return new TextDecoder().decode(buf);
}

function parseJson(raw: string): unknown {
  try {
    return JSON.parse(raw);
  } catch {
    throw new HttpError(400, "body must be JSON");
  }
}

function json(body: unknown, status: number, headers: Record<string, string> = {}): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json", "Cache-Control": "no-store", "X-Content-Type-Options": "nosniff", ...headers },
  });
}
