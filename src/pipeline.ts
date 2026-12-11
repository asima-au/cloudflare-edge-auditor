// Queue consumer: the slow, careful half of ingestion. Each message is one
// transaction already validated at the edge. Processing is idempotent:
// a redelivered message finds its row and only makes sure the audit record exists.

import { classifyWithCascade, type AiDeps } from "./ai-auditor";
import { appendAudit, isConstraintError } from "./audit-trail";
import { canonicalJson } from "./crypto";
import type { Env } from "./env";
import { buildJournal } from "./ledger";
import { classifyDeterministic, evaluateTransaction, type Classified, type Finding, type MealEntertainmentMethod, type RoundingMethod, type TenantProfile } from "./rules-engine";
import { transactionSchema, type TransactionInput } from "./schemas";

export interface QueueMessage {
  tenantId: string;
  txId: string;
  idempotencyKey: string;
  payloadHash: string;
  receivedAt: string;
  tx: TransactionInput;
}

export type ProcessOutcome = "processed" | "duplicate" | "conflict";

/** Errors that will fail the same way on every retry: dead-letter at once. */
export class PermanentError extends Error {
  override name = "PermanentError";
}

interface TenantRow {
  id: string;
  gst_registered: number;
  rounding_method: RoundingMethod;
  meal_entertainment_method: MealEntertainmentMethod;
  aggregated_turnover_cents: number;
  state_holidays: string;
}

export async function processMessage(msg: QueueMessage, env: Env, ai: AiDeps, today: string): Promise<ProcessOutcome> {
  // Messages are re-validated: the queue is a trust boundary too.
  const parsed = transactionSchema.safeParse(msg.tx);
  if (!parsed.success) throw new PermanentError(`invalid transaction in queue: ${parsed.error.message}`);
  const tx = parsed.data;

  const tenant = await env.DB.prepare("SELECT id, gst_registered, rounding_method, aggregated_turnover_cents, state_holidays, meal_entertainment_method FROM tenants WHERE id = ?")
    .bind(msg.tenantId)
    .first<TenantRow>();
  if (!tenant) throw new PermanentError(`unknown tenant ${msg.tenantId}`);

  const existing = await findExisting(env, msg);
  if (existing) return finishExisting(env, msg, existing);

  const profile: TenantProfile = {
    gstRegistered: tenant.gst_registered === 1,
    roundingMethod: tenant.rounding_method,
    aggregatedTurnoverCents: tenant.aggregated_turnover_cents,
    stateHolidays: new Set(JSON.parse(tenant.state_holidays || "[]") as string[]),
    mealEntertainmentMethod: tenant.meal_entertainment_method,
  };

  let classified: Classified[] = [];
  let aiTier = "deterministic";
  let aiModel: string | null = null;
  let needsReview = false;
  const findings: Finding[] = [];
  if (tx.kind !== "payroll") {
    const ai_ = await classifyWithCascade(tx, classifyDeterministic(tx), ai);
    classified = ai_.classified;
    aiTier = ai_.tier;
    aiModel = ai_.model;
    needsReview = ai_.needsReview;
    findings.push(...ai_.findings);
  }

  let ev;
  try {
    ev = evaluateTransaction(tx, classified, profile, today);
  } catch (err) {
    // e.g. a date outside the financial years the tax tables cover.
    throw new PermanentError(err instanceof Error ? err.message : String(err));
  }
  findings.push(...ev.findings);
  findings.push(...(await duplicateFindings(env, msg.tenantId, tx, ev.totals.inclCents)));

  const journal = buildJournal(tx, ev);
  if (findings.some((f) => f.severity === "error")) needsReview = true;

  const accrualDate = tx.kind === "payroll" ? tx.payroll!.payday : tx.paidDate && tx.paidDate < tx.date ? tx.paidDate : tx.date;
  const cashDate = tx.kind === "payroll" ? tx.payroll!.payday : (tx.paidDate ?? null);

  const record = {
    txId: msg.txId,
    idempotencyKey: msg.idempotencyKey,
    payloadHash: msg.payloadHash,
    input: tx,
    classification: classified.map((c, i) => ({ index: i, ...c })),
    ai: { tier: aiTier, model: aiModel },
    evaluation: { fy: ev.fy, totals: ev.totals, bas: ev.bas, invoice: ev.invoice, withholding: ev.withholding, super: ev.superResult, lines: ev.lines },
    findings,
    journal,
    needsReview,
  };
  const recordJson = canonicalJson(record);
  const b = ev.bas;

  const stmts: D1PreparedStatement[] = [
    env.DB.prepare(
      `INSERT INTO transactions (id, tenant_id, idempotency_key, payload_hash, kind, tx_date, accrual_date, cash_date,
        counterparty_name, counterparty_abn, invoice_number, total_incl_cents, gst_cents, credit_cents, withholding_cents,
        g1_cents, g2_cents, g3_cents, g4_cents, g10_cents, g11_cents, gst_1a_cents, gst_1b_cents, w1_cents, w2_cents, w4_cents,
        status, needs_review, ai_tier, ai_model, record_json, received_at, processed_at)
       VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
    ).bind(
      msg.txId, msg.tenantId, msg.idempotencyKey, msg.payloadHash, tx.kind, tx.date, accrualDate, cashDate,
      tx.counterparty.name, tx.counterparty.abn?.replace(/[\s-]/g, "") ?? null, tx.counterparty.invoiceNumber ?? null,
      ev.sign * ev.totals.inclCents, ev.sign * ev.totals.gstCents, ev.sign * ev.totals.creditClaimableCents, ev.withholding.amountCents,
      b.g1, b.g2, b.g3, b.g4, b.g10, b.g11, b.gst1a, b.gst1b, b.w1, b.w2, b.w4,
      needsReview ? "needs_review" : "processed", needsReview ? 1 : 0, aiTier, aiModel, recordJson, msg.receivedAt, new Date().toISOString(),
    ),
    ...journal.map((j, i) =>
      env.DB.prepare("INSERT INTO journal_lines (tx_id, tenant_id, line_no, account, debit_cents, credit_cents, memo) VALUES (?,?,?,?,?,?,?)")
        .bind(msg.txId, msg.tenantId, i, j.account, j.debitCents, j.creditCents, j.memo),
    ),
    ...dedupeFindings(findings).map((f, i) =>
      env.DB.prepare("INSERT INTO findings (tx_id, tenant_id, seq, code, severity, message) VALUES (?,?,?,?,?,?)")
        .bind(msg.txId, msg.tenantId, i, f.code, f.severity, f.message.slice(0, 1000)),
    ),
  ];

  try {
    // D1 runs a batch as one transaction: all rows land or none do.
    await env.DB.batch(stmts);
  } catch (err) {
    if (isConstraintError(err)) {
      // Another delivery of the same idempotency key won the race.
      const winner = await findExisting(env, msg);
      if (winner) return finishExisting(env, msg, winner);
    }
    throw err;
  }

  await appendAudit(env.DB, env.AUDIT, msg.tenantId, { eventId: `tx:${msg.txId}`, type: "transaction.processed", at: msg.receivedAt, data: record });
  return "processed";
}

interface ExistingRow {
  id: string;
  payload_hash: string;
  record_json: string;
  received_at: string;
}

async function findExisting(env: Env, msg: QueueMessage): Promise<ExistingRow | null> {
  return env.DB.prepare("SELECT id, payload_hash, record_json, received_at FROM transactions WHERE tenant_id = ? AND idempotency_key = ?")
    .bind(msg.tenantId, msg.idempotencyKey)
    .first<ExistingRow>();
}

async function finishExisting(env: Env, msg: QueueMessage, row: ExistingRow): Promise<ProcessOutcome> {
  if (row.payload_hash !== msg.payloadHash) {
    await appendAudit(env.DB, env.AUDIT, msg.tenantId, {
      eventId: `conflict:${msg.txId}:${msg.payloadHash}`,
      type: "transaction.idempotency_conflict",
      at: msg.receivedAt,
      data: { txId: row.id, idempotencyKey: msg.idempotencyKey, storedPayloadHash: row.payload_hash, rejectedPayloadHash: msg.payloadHash },
    });
    return "conflict";
  }
  // Same transaction again: make sure its audit record made it (a crash may
  // have happened between the D1 write and the audit append). The record
  // comes from D1, so it is exactly what was hashed the first time.
  await appendAudit(env.DB, env.AUDIT, msg.tenantId, { eventId: `tx:${row.id}`, type: "transaction.processed", at: row.received_at, data: JSON.parse(row.record_json) });
  return "duplicate";
}

async function duplicateFindings(env: Env, tenantId: string, tx: TransactionInput, totalIncl: number): Promise<Finding[]> {
  if (tx.kind === "payroll") return [];
  const abn = tx.counterparty.abn?.replace(/[\s-]/g, "");
  if (abn && tx.counterparty.invoiceNumber) {
    const dup = await env.DB.prepare("SELECT id FROM transactions WHERE tenant_id = ? AND kind = ? AND counterparty_abn = ? AND invoice_number = ? LIMIT 1")
      .bind(tenantId, tx.kind, abn, tx.counterparty.invoiceNumber)
      .first<{ id: string }>();
    if (dup) return [{ code: "DUPLICATE_INVOICE", severity: "error", message: `invoice ${tx.counterparty.invoiceNumber} from ABN ${abn} was already recorded as ${dup.id}` }];
  }
  const near = await env.DB.prepare(
    `SELECT id FROM transactions WHERE tenant_id = ? AND kind = ? AND counterparty_name = ? AND ABS(total_incl_cents) = ?
       AND tx_date BETWEEN date(?, '-7 days') AND date(?, '+7 days') LIMIT 1`,
  )
    .bind(tenantId, tx.kind, tx.counterparty.name, totalIncl, tx.date, tx.date)
    .first<{ id: string }>();
  return near ? [{ code: "POSSIBLE_DUPLICATE", severity: "warning", message: `same counterparty and amount within 7 days as ${near.id}` }] : [];
}

function dedupeFindings(findings: Finding[]): Finding[] {
  const seen = new Set<string>();
  return findings.filter((f) => {
    const k = `${f.code}|${f.message}`;
    if (seen.has(k)) return false;
    seen.add(k);
    return true;
  });
}

/** Retry delay for attempt n (1-based): 10s, 20s, 40s, 80s, 160s… capped at 15 min, with jitter. */
export function backoffSeconds(attempt: number): number {
  const base = Math.min(900, 10 * 2 ** Math.max(0, attempt - 1));
  return Math.round(base * (0.8 + Math.random() * 0.4));
}
