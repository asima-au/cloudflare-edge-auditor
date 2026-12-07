// Tamper-evident audit trail. Each tenant has a hash chain:
//   hash(n) = SHA-256(canonical JSON of { tenantId, seq, prevHash, eventId, type, at, data })
// D1 holds the chain index (one row per seq, primary key (tenant, seq), so
// the chain cannot fork). R2 holds the full record under a key that includes
// its hash; an R2 bucket lock rule keeps it undeletable for the retention period.

import { canonicalJson, sha256Hex } from "./crypto";

export const GENESIS_HASH = "0".repeat(64);

export interface AuditEvent {
  /** Unique per tenant; appending the same event twice is a no-op. */
  eventId: string;
  type: string;
  at: string;
  data: unknown;
}

export interface AuditRecord extends AuditEvent {
  tenantId: string;
  seq: number;
  prevHash: string;
  hash: string;
}

export async function hashRecord(r: Omit<AuditRecord, "hash">): Promise<string> {
  return sha256Hex(canonicalJson({ tenantId: r.tenantId, seq: r.seq, prevHash: r.prevHash, eventId: r.eventId, type: r.type, at: r.at, data: r.data }));
}

export function r2Key(tenantId: string, seq: number, hash: string): string {
  return `audit/${tenantId}/${String(seq).padStart(12, "0")}-${hash}.json`;
}

/**
 * Appends an event. Concurrent appends race on the (tenant, seq) primary key;
 * the loser re-reads the head and tries again. Idempotent on eventId.
 */
export async function appendAudit(db: D1Database, bucket: R2Bucket, tenantId: string, event: AuditEvent, maxAttempts = 8): Promise<AuditRecord> {
  for (let attempt = 0; attempt < maxAttempts; attempt++) {
    const existing = await db
      .prepare("SELECT seq, prev_hash, hash, event_type, created_at FROM audit_log WHERE tenant_id = ? AND event_id = ?")
      .bind(tenantId, event.eventId)
      .first<{ seq: number; prev_hash: string; hash: string; event_type: string; created_at: string }>();
    if (existing) {
      const rec: AuditRecord = { ...event, tenantId, seq: existing.seq, prevHash: existing.prev_hash, hash: existing.hash };
      const key = r2Key(tenantId, existing.seq, existing.hash);
      if (await bucket.head(key)) return rec;
      // An earlier attempt claimed the seq but died before R2 had the record.
      // Rewrite it only if this event is byte-for-byte the one that was hashed
      // (callers pass a deterministic `at` for exactly this reason).
      const recomputed = await hashRecord({ ...event, tenantId, seq: existing.seq, prevHash: existing.prev_hash });
      if (recomputed !== existing.hash) {
        throw new Error(`audit event ${event.eventId} was re-sent with different content; seq ${existing.seq} needs manual repair`);
      }
      await putRecord(bucket, rec);
      return rec;
    }

    const head = await db
      .prepare("SELECT seq, hash FROM audit_log WHERE tenant_id = ? ORDER BY seq DESC LIMIT 1")
      .bind(tenantId)
      .first<{ seq: number; hash: string }>();
    const seq = (head?.seq ?? 0) + 1;
    const prevHash = head?.hash ?? GENESIS_HASH;
    const base = { ...event, tenantId, seq, prevHash };
    const hash = await hashRecord(base);
    const rec: AuditRecord = { ...base, hash };

    try {
      await db
        .prepare("INSERT INTO audit_log (tenant_id, seq, event_id, event_type, prev_hash, hash, r2_key, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)")
        .bind(tenantId, seq, event.eventId, event.type, prevHash, hash, r2Key(tenantId, seq, hash), event.at)
        .run();
    } catch (err) {
      if (isConstraintError(err)) {
        await new Promise((r) => setTimeout(r, 5 + Math.floor(Math.random() * 20) * (attempt + 1)));
        continue;
      }
      throw err;
    }
    await putRecord(bucket, rec);
    return rec;
  }
  throw new Error(`audit append for tenant ${tenantId} lost the race ${maxAttempts} times`);
}

async function putRecord(bucket: R2Bucket, rec: AuditRecord): Promise<void> {
  const key = r2Key(rec.tenantId, rec.seq, rec.hash);
  const body = canonicalJson(rec);
  const checksum = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(body));
  await bucket.put(key, body, {
    httpMetadata: { contentType: "application/json" },
    customMetadata: { seq: String(rec.seq), hash: rec.hash, prevHash: rec.prevHash, type: rec.type },
    // R2 verifies the upload against this digest and rejects a corrupted body.
    sha256: checksum,
  });
}

export function isConstraintError(err: unknown): boolean {
  return err instanceof Error && /UNIQUE constraint failed|PRIMARY KEY|SQLITE_CONSTRAINT/i.test(err.message);
}

export interface ChainVerification {
  ok: boolean;
  checked: number;
  firstBadSeq: number | null;
  reason: string | null;
}

/**
 * Verifies a stretch of the chain: every record's hash recomputes from its
 * content (read from R2), and every prevHash equals the hash before it.
 */
export async function verifyChain(db: D1Database, bucket: R2Bucket, tenantId: string, fromSeq: number, limit: number): Promise<ChainVerification> {
  const { results } = await db
    .prepare("SELECT seq, prev_hash, hash, r2_key FROM audit_log WHERE tenant_id = ? AND seq >= ? ORDER BY seq ASC LIMIT ?")
    .bind(tenantId, fromSeq, limit)
    .all<{ seq: number; prev_hash: string; hash: string; r2_key: string }>();

  let expectedPrev: string | null = null;
  if (fromSeq > 1) {
    const before = await db.prepare("SELECT hash FROM audit_log WHERE tenant_id = ? AND seq = ?").bind(tenantId, fromSeq - 1).first<{ hash: string }>();
    expectedPrev = before?.hash ?? null;
  } else {
    expectedPrev = GENESIS_HASH;
  }

  let expectedSeq = fromSeq;
  for (const row of results) {
    const bad = (reason: string): ChainVerification => ({ ok: false, checked: row.seq - fromSeq, firstBadSeq: row.seq, reason });
    if (row.seq !== expectedSeq) return bad(`gap: expected seq ${expectedSeq}`);
    if (expectedPrev !== null && row.prev_hash !== expectedPrev) return bad("prevHash does not match the previous record");
    const obj = await bucket.get(row.r2_key);
    if (!obj) return bad("record missing from R2");
    const rec = JSON.parse(await obj.text()) as AuditRecord;
    const recomputed = await hashRecord({ tenantId: rec.tenantId, seq: rec.seq, prevHash: rec.prevHash, eventId: rec.eventId, type: rec.type, at: rec.at, data: rec.data });
    if (recomputed !== row.hash || rec.hash !== row.hash || rec.tenantId !== tenantId) return bad("content does not match its hash");
    expectedPrev = row.hash;
    expectedSeq++;
  }
  return { ok: true, checked: results.length, firstBadSeq: null, reason: null };
}
