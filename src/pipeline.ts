// Queue consumer: the slow, careful half of ingestion. Each message is one
// transaction already validated at the edge. Processing is idempotent:
// a redelivered message finds its row and only makes sure the audit record exists.

import { isValidAbn, normalizeAbn } from "./abn";
import { supplierStatus, type SupplierStatus } from "./abr-lookup";
import { classifyWithCascade, type AiDeps } from "./ai-auditor";
import { appendAudit, isConstraintError } from "./audit-trail";
import { canonicalJson } from "./crypto";
import type { Env } from "./env";
import { buildJournal } from "./ledger";
import { ZERO_BAS, classifyDeterministic, evaluateTransaction, type Classified, type Finding, type MealEntertainmentMethod, type RoundingMethod, type TenantProfile } from "./rules-engine";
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

export async function processMessage(msg: QueueMessage, env: Env, ai: AiDeps, today: string, fetchImpl?: typeof fetch): Promise<ProcessOutcome> {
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

  // Live ABR check of the supplier's ABN, as at the invoice date. Only for purchases with a
  // well-formed ABN (a bad checksum is already an error); never blocks on the register being down.
  let supplier: SupplierStatus | null = null;
  const supplierAbn = tx.taxInvoice?.sellerAbn ?? tx.counterparty.abn;
  if (tx.kind === "purchase" && supplierAbn && isValidAbn(supplierAbn)) {
    supplier = await supplierStatus(supplierAbn, tx.taxInvoice?.issueDate ?? tx.date, { guid: env.ABR_GUID, publicLookup: env.ABR_PUBLIC_LOOKUP !== "off", cache: env.CACHE, fetchImpl });
  }

  let ev;
  try {
    ev = evaluateTransaction(tx, classified, profile, today, supplier);
  } catch (err) {
    // e.g. a date outside the financial years the tax tables cover.
    throw new PermanentError(err instanceof Error ? err.message : String(err));
  }
  findings.push(...ev.findings);
  const dup = await duplicateCheck(env, msg.tenantId, tx, ev.totals.inclCents);
  findings.push(...dup.findings);

  // A suspected duplicate never reaches the ledger or the BAS: it is stored, held and reviewed.
  const held = dup.hold;
  const journal = held ? [] : buildJournal(tx, ev);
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
    supplier,
    findings,
    journal,
    needsReview,
    held,
  };
  const recordJson = canonicalJson(record);
  const b = held ? ZERO_BAS : ev.bas;

  const stmts: D1PreparedStatement[] = [
    env.DB.prepare(
      `INSERT INTO transactions (id, tenant_id, idempotency_key, payload_hash, kind, tx_date, accrual_date, cash_date,
        counterparty_name, counterparty_abn, invoice_number, total_incl_cents, gst_cents, credit_cents, withholding_cents,
        g1_cents, g2_cents, g3_cents, g4_cents, g10_cents, g11_cents, gst_1a_cents, gst_1b_cents, w1_cents, w2_cents, w4_cents,
        status, needs_review, ai_tier, ai_model, record_json, received_at, processed_at, invoice_number_norm, dup_fingerprint, held)
       VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
    ).bind(
      msg.txId, msg.tenantId, msg.idempotencyKey, msg.payloadHash, tx.kind, tx.date, accrualDate, cashDate,
      tx.counterparty.name, tx.counterparty.abn?.replace(/[\s-]/g, "") ?? null, tx.counterparty.invoiceNumber ?? null,
      ev.sign * ev.totals.inclCents, ev.sign * ev.totals.gstCents, held ? 0 : ev.sign * ev.totals.creditClaimableCents, held ? 0 : ev.withholding.amountCents,
      b.g1, b.g2, b.g3, b.g4, b.g10, b.g11, b.gst1a, b.gst1b, b.w1, b.w2, b.w4,
      needsReview ? "needs_review" : "processed", needsReview ? 1 : 0, aiTier, aiModel, recordJson, msg.receivedAt, new Date().toISOString(),
      dup.invoiceNumberNorm, dup.fingerprint, held ? 1 : 0,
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

/**
 * Invoice numbers as printed vary ("INV-00123", "inv 123", "#123"): uppercase, keep letters and
 * digits, drop an INV/INVOICE prefix and leading zeros. Null when nothing is left.
 */
export function normalizeInvoiceNumber(raw: string | undefined): string | null {
  if (!raw) return null;
  let s = raw.toUpperCase().replace(/[^A-Z0-9]/g, "");
  s = s.replace(/^(TAXINVOICE|INVOICE|INV)(?=\d)/, "").replace(/^0+(?=\d)/, "");
  return s.length ? s : null;
}

/** Supplier ABN | normalised invoice number | invoice date | exact total in cents. */
export function duplicateFingerprint(abn: string, invoiceNumberNorm: string | null, date: string, totalInclCents: number): string {
  return `${abn}|${invoiceNumberNorm ?? ""}|${date}|${Math.abs(totalInclCents)}`;
}

interface DuplicateCheck {
  findings: Finding[];
  /** Hold the transaction out of the ledger and the BAS until a person decides. */
  hold: boolean;
  invoiceNumberNorm: string | null;
  fingerprint: string | null;
}

async function duplicateCheck(env: Env, tenantId: string, tx: TransactionInput, totalIncl: number): Promise<DuplicateCheck> {
  if (tx.kind === "payroll") return { findings: [], hold: false, invoiceNumberNorm: null, fingerprint: null };
  const rawAbn = tx.taxInvoice?.sellerAbn ?? tx.counterparty.abn;
  const abn = rawAbn && isValidAbn(rawAbn) ? normalizeAbn(rawAbn) : null;
  const norm = normalizeInvoiceNumber(tx.counterparty.invoiceNumber);
  const fingerprint = abn ? duplicateFingerprint(abn, norm, tx.date, totalIncl) : null;
  const result: DuplicateCheck = { findings: [], hold: false, invoiceNumberNorm: norm, fingerprint };

  if (abn) {
    // 1. Exact composite key: same supplier, invoice number, date and total.
    let match = await env.DB.prepare("SELECT id FROM transactions WHERE tenant_id = ? AND kind = ? AND dup_fingerprint = ? LIMIT 1")
      .bind(tenantId, tx.kind, fingerprint)
      .first<{ id: string }>();
    // 2. No invoice number (a parking ticket, a till receipt): same ABN and exact total within a day.
    if (!match && !norm) {
      match = await env.DB.prepare(
        `SELECT id FROM transactions WHERE tenant_id = ? AND kind = ? AND counterparty_abn = ? AND invoice_number_norm IS NULL
           AND ABS(total_incl_cents) = ? AND tx_date BETWEEN date(?, '-1 day') AND date(?, '+1 day') LIMIT 1`,
      )
        .bind(tenantId, tx.kind, abn, Math.abs(totalIncl), tx.date, tx.date)
        .first<{ id: string }>();
    }
    if (match) {
      result.hold = true;
      result.findings.push({
        code: "DUPLICATE_SUSPECTED",
        severity: "error",
        message: norm
          ? `same supplier ABN, invoice number, date and total as ${match.id}; held out of the ledger and BAS until reviewed`
          : `no invoice number, and the same supplier ABN and total within a day as ${match.id}; held out of the ledger and BAS until reviewed`,
        detail: { matchedTxId: match.id, fingerprint },
      });
      return result;
    }
    // 3. Same invoice number from the same supplier, but a different date or total: reused or amended.
    if (norm) {
      const reused = await env.DB.prepare(
        "SELECT id FROM transactions WHERE tenant_id = ? AND kind = ? AND counterparty_abn = ? AND (invoice_number_norm = ? OR invoice_number = ?) LIMIT 1",
      )
        .bind(tenantId, tx.kind, abn, norm, tx.counterparty.invoiceNumber ?? "")
        .first<{ id: string }>();
      if (reused) {
        result.findings.push({ code: "DUPLICATE_INVOICE", severity: "error", message: `invoice ${tx.counterparty.invoiceNumber} from ABN ${abn} was already recorded as ${reused.id} with a different date or total` });
        return result;
      }
    }
  }
  // 4. Softer signal: same counterparty name and amount within 7 days.
  const near = await env.DB.prepare(
    `SELECT id FROM transactions WHERE tenant_id = ? AND kind = ? AND counterparty_name = ? AND ABS(total_incl_cents) = ?
       AND tx_date BETWEEN date(?, '-7 days') AND date(?, '+7 days') LIMIT 1`,
  )
    .bind(tenantId, tx.kind, tx.counterparty.name, Math.abs(totalIncl), tx.date, tx.date)
    .first<{ id: string }>();
  if (near) result.findings.push({ code: "POSSIBLE_DUPLICATE", severity: "warning", message: `same counterparty and amount within 7 days as ${near.id}` });
  return result;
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
