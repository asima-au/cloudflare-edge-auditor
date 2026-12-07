// Authentication, tenant isolation and abuse limits.
//
// API keys look like `eak_<keyId>_<secret>`. Only SHA-256(secret) is stored
// (D1 table api_keys), so a database leak does not leak usable keys. The key
// decides the tenant: no request can name its own tenant_id.

import { hmacSha256Hex, sha256Hex, timingSafeEqual } from "./crypto";
import type { Env } from "./env";

export interface Principal {
  tenantId: string;
  keyId: string;
}

interface CachedKey {
  tenantId: string;
  secretHash: string;
  revoked: boolean;
}

const KEY_CACHE_TTL_SECONDS = 300;
const KEY_RE = /^eak_([a-f0-9]{16})_([A-Za-z0-9_-]{32,64})$/;

export async function authenticate(request: Request, env: Env): Promise<Principal | null> {
  const header = request.headers.get("Authorization") ?? "";
  if (!header.startsWith("Bearer ")) return null;
  const m = KEY_RE.exec(header.slice(7).trim());
  if (!m) return null;
  const [, keyId, secret] = m as unknown as [string, string, string];

  // KV is a cache in front of D1. Revocation reaches every edge within KEY_CACHE_TTL_SECONDS.
  let entry = await env.CACHE.get<CachedKey>(`key:${keyId}`, "json");
  if (!entry) {
    const row = await env.DB.prepare("SELECT tenant_id, secret_hash, revoked_at FROM api_keys WHERE key_id = ?")
      .bind(keyId)
      .first<{ tenant_id: string; secret_hash: string; revoked_at: string | null }>();
    if (!row) return null;
    entry = { tenantId: row.tenant_id, secretHash: row.secret_hash, revoked: row.revoked_at !== null };
    await env.CACHE.put(`key:${keyId}`, JSON.stringify(entry), { expirationTtl: KEY_CACHE_TTL_SECONDS });
  }
  if (entry.revoked) return null;
  if (!timingSafeEqual(await sha256Hex(secret), entry.secretHash)) return null;
  return { tenantId: entry.tenantId, keyId };
}

/** Per-tenant request limit (configured in wrangler.toml). Atomic per location, unlike a KV counter. */
export async function withinRateLimit(env: Env, tenantId: string): Promise<boolean> {
  const { success } = await env.RATE_LIMITER.limit({ key: `tenant:${tenantId}` });
  return success;
}

// ───────────────────────────── Webhooks ─────────────────────────────
// Inbound webhooks (e.g. from a bank feed or accounting system) are signed:
//   X-Edge-Auditor-Tenant: <tenantId>
//   X-Edge-Auditor-Signature: t=<unix seconds>,v1=<hex HMAC-SHA256 of "<t>.<raw body>">
// Each tenant's signing key is derived from WEBHOOK_MASTER_KEY, so there is
// no per-tenant secret to store; rotate by changing the version label.

const WEBHOOK_TOLERANCE_SECONDS = 300;
const WEBHOOK_KEY_VERSION = "v1";

export async function tenantWebhookKey(masterKey: string, tenantId: string): Promise<string> {
  return hmacSha256Hex(masterKey, `webhook:${WEBHOOK_KEY_VERSION}:${tenantId}`);
}

export async function signWebhook(masterKey: string, tenantId: string, body: string, unixSeconds: number): Promise<string> {
  const key = await tenantWebhookKey(masterKey, tenantId);
  return `t=${unixSeconds},v1=${await hmacSha256Hex(key, `${unixSeconds}.${body}`)}`;
}

export type WebhookCheck = { ok: true; tenantId: string } | { ok: false; reason: string };

export async function verifyWebhook(
  env: Env,
  headers: Headers,
  rawBody: string,
  nowSeconds: number,
): Promise<WebhookCheck> {
  if (!env.WEBHOOK_MASTER_KEY) return { ok: false, reason: "webhooks are not configured" };
  const tenantId = headers.get("X-Edge-Auditor-Tenant") ?? "";
  if (!/^[A-Za-z0-9_-]{1,64}$/.test(tenantId)) return { ok: false, reason: "missing or malformed tenant header" };
  const sig = headers.get("X-Edge-Auditor-Signature") ?? "";
  const m = /^t=(\d{1,12}),v1=([a-f0-9]{64})$/.exec(sig);
  if (!m) return { ok: false, reason: "missing or malformed signature" };
  const t = Number(m[1]);
  if (Math.abs(nowSeconds - t) > WEBHOOK_TOLERANCE_SECONDS) return { ok: false, reason: "signature timestamp outside tolerance" };

  const key = await tenantWebhookKey(env.WEBHOOK_MASTER_KEY, tenantId);
  const expected = await hmacSha256Hex(key, `${t}.${rawBody}`);
  if (!timingSafeEqual(expected, m[2]!)) return { ok: false, reason: "signature does not match" };

  // Replay guard. KV is eventually consistent, so this is best effort across
  // locations; ingestion is idempotent on idempotencyKey, so a replay that
  // slips through still cannot create a second transaction.
  const replayKey = `replay:${m[2]}`;
  if (await env.CACHE.get(replayKey)) return { ok: false, reason: "signature already used" };
  await env.CACHE.put(replayKey, "1", { expirationTtl: WEBHOOK_TOLERANCE_SECONDS * 2 });

  const tenant = await env.DB.prepare("SELECT id FROM tenants WHERE id = ?").bind(tenantId).first<{ id: string }>();
  if (!tenant) return { ok: false, reason: "unknown tenant" };
  return { ok: true, tenantId };
}
