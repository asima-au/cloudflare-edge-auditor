-- Cloudflare Edge Auditor: initial schema.
-- Every business table carries tenant_id and every query filters on it.
-- Money columns are INTEGER cents. Processed records are immutable: triggers
-- refuse UPDATE/DELETE on the ledger, findings and audit index, so a
-- correction is a new (adjustment) transaction, never an edit.

CREATE TABLE tenants (
  id TEXT PRIMARY KEY CHECK (length(id) BETWEEN 1 AND 64),
  name TEXT NOT NULL,
  entity_type TEXT NOT NULL CHECK (entity_type IN ('standard', 'nfp', 'taxi_rideshare')),
  abn TEXT,
  gst_registered INTEGER NOT NULL CHECK (gst_registered IN (0, 1)),
  accounting_basis TEXT NOT NULL DEFAULT 'accruals' CHECK (accounting_basis IN ('cash', 'accruals')),
  bas_frequency TEXT NOT NULL DEFAULT 'quarterly' CHECK (bas_frequency IN ('monthly', 'quarterly')),
  simpler_bas INTEGER NOT NULL DEFAULT 0 CHECK (simpler_bas IN (0, 1)),
  agent_lodged INTEGER NOT NULL DEFAULT 0 CHECK (agent_lodged IN (0, 1)),
  rounding_method TEXT NOT NULL DEFAULT 'invoice' CHECK (rounding_method IN ('invoice', 'supply')),
  gst_turnover_cents INTEGER NOT NULL DEFAULT 0,
  aggregated_turnover_cents INTEGER NOT NULL DEFAULT 0,
  -- JSON array of YYYY-MM-DD state/territory public holidays.
  state_holidays TEXT NOT NULL DEFAULT '[]',
  created_at TEXT NOT NULL
);

CREATE TABLE api_keys (
  key_id TEXT PRIMARY KEY,
  tenant_id TEXT NOT NULL REFERENCES tenants(id),
  -- SHA-256 hex of the secret part; the secret itself is never stored.
  secret_hash TEXT NOT NULL CHECK (length(secret_hash) = 64),
  label TEXT,
  created_at TEXT NOT NULL,
  revoked_at TEXT
);
CREATE INDEX api_keys_tenant ON api_keys (tenant_id);

CREATE TABLE transactions (
  id TEXT PRIMARY KEY,
  tenant_id TEXT NOT NULL REFERENCES tenants(id),
  idempotency_key TEXT NOT NULL,
  payload_hash TEXT NOT NULL,
  kind TEXT NOT NULL CHECK (kind IN ('sale', 'purchase', 'payroll')),
  tx_date TEXT NOT NULL,
  -- Accruals attribution: earlier of invoice and payment. Cash attribution: payment (NULL while unpaid).
  accrual_date TEXT NOT NULL,
  cash_date TEXT,
  counterparty_name TEXT NOT NULL,
  counterparty_abn TEXT,
  invoice_number TEXT,
  total_incl_cents INTEGER NOT NULL,
  gst_cents INTEGER NOT NULL,
  credit_cents INTEGER NOT NULL,
  withholding_cents INTEGER NOT NULL,
  g1_cents INTEGER NOT NULL, g2_cents INTEGER NOT NULL, g3_cents INTEGER NOT NULL, g4_cents INTEGER NOT NULL,
  g10_cents INTEGER NOT NULL, g11_cents INTEGER NOT NULL,
  gst_1a_cents INTEGER NOT NULL, gst_1b_cents INTEGER NOT NULL,
  w1_cents INTEGER NOT NULL, w2_cents INTEGER NOT NULL, w4_cents INTEGER NOT NULL,
  status TEXT NOT NULL CHECK (status IN ('processed', 'needs_review')),
  needs_review INTEGER NOT NULL CHECK (needs_review IN (0, 1)),
  ai_tier TEXT NOT NULL,
  ai_model TEXT,
  -- Canonical JSON of everything the audit record hashes.
  record_json TEXT NOT NULL,
  received_at TEXT NOT NULL,
  processed_at TEXT NOT NULL,
  UNIQUE (tenant_id, idempotency_key)
);
CREATE INDEX tx_accrual ON transactions (tenant_id, accrual_date);
CREATE INDEX tx_cash ON transactions (tenant_id, cash_date);
CREATE INDEX tx_invoice ON transactions (tenant_id, kind, counterparty_abn, invoice_number);
CREATE INDEX tx_near_dup ON transactions (tenant_id, kind, counterparty_name, tx_date);
CREATE INDEX tx_review ON transactions (tenant_id, needs_review);

CREATE TABLE journal_lines (
  tx_id TEXT NOT NULL REFERENCES transactions(id),
  tenant_id TEXT NOT NULL,
  line_no INTEGER NOT NULL,
  account TEXT NOT NULL,
  debit_cents INTEGER NOT NULL CHECK (debit_cents >= 0),
  credit_cents INTEGER NOT NULL CHECK (credit_cents >= 0),
  memo TEXT NOT NULL DEFAULT '',
  CHECK ((debit_cents > 0 AND credit_cents = 0) OR (credit_cents > 0 AND debit_cents = 0)),
  PRIMARY KEY (tx_id, line_no)
);
CREATE INDEX journal_tenant_account ON journal_lines (tenant_id, account);

CREATE TABLE findings (
  tx_id TEXT NOT NULL REFERENCES transactions(id),
  tenant_id TEXT NOT NULL,
  seq INTEGER NOT NULL,
  code TEXT NOT NULL,
  severity TEXT NOT NULL CHECK (severity IN ('info', 'warning', 'error')),
  message TEXT NOT NULL,
  PRIMARY KEY (tx_id, seq)
);
CREATE INDEX findings_tenant_code ON findings (tenant_id, code);

CREATE TABLE audit_log (
  tenant_id TEXT NOT NULL,
  seq INTEGER NOT NULL CHECK (seq >= 1),
  event_id TEXT NOT NULL,
  event_type TEXT NOT NULL,
  prev_hash TEXT NOT NULL CHECK (length(prev_hash) = 64),
  hash TEXT NOT NULL CHECK (length(hash) = 64),
  r2_key TEXT NOT NULL,
  created_at TEXT NOT NULL,
  PRIMARY KEY (tenant_id, seq),
  UNIQUE (tenant_id, event_id)
);

CREATE TABLE dead_letters (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  tx_id TEXT NOT NULL,
  tenant_id TEXT NOT NULL,
  idempotency_key TEXT NOT NULL,
  error TEXT NOT NULL,
  attempts INTEGER NOT NULL,
  payload_json TEXT NOT NULL,
  created_at TEXT NOT NULL
);
CREATE INDEX dead_letters_tenant_tx ON dead_letters (tenant_id, tx_id);

-- Immutability: processed records can be added to, never changed or removed.
CREATE TRIGGER transactions_no_update BEFORE UPDATE ON transactions BEGIN SELECT RAISE(ABORT, 'transactions are immutable; post an adjustment'); END;
CREATE TRIGGER transactions_no_delete BEFORE DELETE ON transactions BEGIN SELECT RAISE(ABORT, 'transactions are immutable; post an adjustment'); END;
CREATE TRIGGER journal_no_update BEFORE UPDATE ON journal_lines BEGIN SELECT RAISE(ABORT, 'journal lines are immutable'); END;
CREATE TRIGGER journal_no_delete BEFORE DELETE ON journal_lines BEGIN SELECT RAISE(ABORT, 'journal lines are immutable'); END;
CREATE TRIGGER findings_no_update BEFORE UPDATE ON findings BEGIN SELECT RAISE(ABORT, 'findings are immutable'); END;
CREATE TRIGGER findings_no_delete BEFORE DELETE ON findings BEGIN SELECT RAISE(ABORT, 'findings are immutable'); END;
CREATE TRIGGER audit_no_update BEFORE UPDATE ON audit_log BEGIN SELECT RAISE(ABORT, 'the audit log is append-only'); END;
CREATE TRIGGER audit_no_delete BEFORE DELETE ON audit_log BEGIN SELECT RAISE(ABORT, 'the audit log is append-only'); END;
