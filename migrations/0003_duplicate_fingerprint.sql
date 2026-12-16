-- Duplicate detection on a deterministic composite key, checked before a
-- transaction reaches the ledger:
--   supplier ABN | normalised invoice number | invoice date | exact total in cents
-- A transaction without an invoice number (a parking ticket, say) keeps an
-- empty number in its key and is matched on ABN + exact total within a day.
-- A suspected duplicate is stored but held: no journal lines, no BAS amounts,
-- and it waits in the review queue.
ALTER TABLE transactions ADD COLUMN invoice_number_norm TEXT;
ALTER TABLE transactions ADD COLUMN dup_fingerprint TEXT;
ALTER TABLE transactions ADD COLUMN held INTEGER NOT NULL DEFAULT 0 CHECK (held IN (0, 1));
CREATE INDEX tx_dup_fingerprint ON transactions (tenant_id, kind, dup_fingerprint);
CREATE INDEX tx_dup_no_number ON transactions (tenant_id, kind, counterparty_abn, tx_date);
