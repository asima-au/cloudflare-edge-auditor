# Cloudflare Edge Auditor

[![Tests](https://github.com/asima-au/cloudflare-edge-auditor/actions/workflows/test.yml/badge.svg)](https://github.com/asima-au/cloudflare-edge-auditor/actions/workflows/test.yml)

> **Status:** deployed and tested live on Cloudflare (10 December 2026, test
> instance; [results below](#live-test-10-december-2026)). 62 automated tests
> pass in CI. Not yet in production use with real client data. This is not
> tax advice: the statutory figures are sourced from the ATO (see below), but
> check them with a registered tax agent before relying on any output.

An Australian GST, BAS and payroll compliance engine on Cloudflare Workers.
Deterministic tax rules do the work; AI is used only to label a line's GST
treatment when the rules cannot, and it never computes an amount.

## How a transaction flows

```
POST /v1/transactions ──► auth (API key → tenant) ──► rate limit ──► Zod validation
        │                                                              │
        ◄──────────── 202 Accepted (no D1 write, no AI call) ◄── Queue.send (durable)
                                                                       │
Queue consumer ─► re-validate ─► idempotency check (D1 UNIQUE tenant+key)
              ─► rules-engine.classifyDeterministic ─► ai-auditor cascade (only if needed)
              ─► rules-engine.evaluateTransaction (GST, invoice, withholding, FBT, car limit, super)
              ─► duplicate-invoice detection ─► ledger.buildJournal (must balance)
              ─► one D1 batch (transaction + journal + findings, all or nothing)
              ─► audit-trail.appendAudit (SHA-256 hash chain: D1 index + R2 record)
Failures: exponential backoff with jitter (10 s → 15 min), 6 retries, then the DLQ → dead_letters table.
```

| File | Role |
| --- | --- |
| `src/rules-engine.ts` | Pure, deterministic tax rules: GST registration, rounding (invoice/supply), tax-invoice elements, no-ABN withholding, BAS labels and due dates, entertainment/FBT, car limit, instant asset write-off, SG and Payday Super, resident income tax |
| `src/tax-tables.ts` | Every statutory figure, by financial year, with its ATO source |
| `src/ai-auditor.ts` | Classification cascade: rules → Llama 3.3 70B → GPT-OSS 120B (≥ $1,000 or low confidence) → conservative default + review flag. A model never lowers the GST payable without human review |
| `src/ledger.ts` | Double-entry journals; unbalanced journals are refused |
| `src/audit-trail.ts` | Tamper-evident hash chain per tenant; `verifyChain` recomputes it |
| `src/security.ts` | Hashed API keys, tenant isolation, HMAC webhooks, rate limiting |
| `src/pipeline.ts` | Queue consumer |
| `src/index.ts` | HTTP routes, queue and DLQ handlers |
| `migrations/` | D1 schema (`0001_init.sql`; triggers make processed records immutable) and the meal entertainment election (`0002`) |

## Guarantees and how they are enforced

- **Exact money**: amounts are integer cents end to end (Zod rejects fractions); division uses BigInt; GST rounds to the nearest cent, half up.
- **No lost data**: the 202 is returned only after `Queue.send` resolves; processing retries with backoff; poison messages land in `dead_letters` and show as `failed` on `GET /v1/transactions/:id`.
- **No double counting**: `UNIQUE (tenant_id, idempotency_key)` in D1 is the guarantee; a KV entry only short-circuits retries. The same key with a different body is a 409 (or, if it races past KV, an audited conflict).
- **Immutable records**: triggers refuse UPDATE/DELETE on transactions, journals, findings and the audit index. Corrections are adjustment notes (`"adjustment": true`).
- **Tamper evidence**: each audit record's hash covers its content and the previous hash; `GET /v1/audit/verify` recomputes the chain from R2.
- **Tenant isolation**: the tenant comes from the API key, never from the request, and every query filters on `tenant_id`.
- **AI containment**: the model chooses from fixed enums, its JSON is schema-checked, it cannot override a client- or rule-given treatment, and the transaction text is passed as data.

## API

All `/v1` routes need `Authorization: Bearer eak_<keyId>_<secret>`, except the webhook.

| Method | Path | |
| --- | --- | --- |
| POST | `/v1/transactions` | One transaction → `202 {id}` (`200` duplicate, `409` key reuse, `422` invalid) |
| POST | `/v1/transactions/batch` | `{ "transactions": [...] }`, up to 100 → `207` with a status per item |
| GET | `/v1/transactions/:id` | `pending`, `processed`, `needs_review` or `failed`, with findings, BAS effect and journal |
| GET | `/v1/bas?from=&to=[&basis=cash\|accruals][&simpler=true]` | BAS labels in whole dollars (and cents), net GST, due date, review warnings |
| GET | `/v1/obligations` | Frequency, cash-basis and Simpler BAS eligibility from GST turnover |
| GET | `/v1/audit/verify?from=1&limit=500` | Recomputes the tenant's hash chain |
| POST | `/v1/webhooks/transactions` | Same body as `/v1/transactions`; signed with `X-Edge-Auditor-Tenant` and `X-Edge-Auditor-Signature: t=<unix>,v1=<hmac>` |

Example body (amounts in cents):

```json
{
  "idempotencyKey": "bill-2026-08-0142",
  "kind": "purchase",
  "date": "2026-08-14",
  "paidDate": "2026-08-20",
  "currency": "AUD",
  "amountsIncludeGst": true,
  "counterparty": { "name": "Officeworks", "abn": "51 824 753 556", "invoiceNumber": "INV-100" },
  "lines": [{ "description": "printer paper", "amountCents": 110000, "gstTreatment": "taxable" }],
  "statedGstCents": 10000,
  "taxInvoice": {
    "labelledTaxInvoice": true, "sellerName": "Officeworks", "sellerAbn": "51824753556",
    "issueDate": "2026-08-14", "itemsDescribed": true, "gstShownCents": 10000,
    "taxableExtentShown": true, "buyerName": "Acme Pty Ltd"
  }
}
```

## Statutory figures (checked 7 December 2026)

| Rule | 2025-26 | 2026-27 |
| --- | --- | --- |
| GST registration | $75k; NFP $150k; taxi/ride-sourcing $0 | same |
| Receipt only | ≤ $82.50 incl. GST | same |
| Buyer identity on tax invoice | ≥ $1,000 incl. GST | same |
| No-ABN withholding | 47% when > $75 excl. GST | same |
| Monthly BAS / cash basis & Simpler BAS | ≥ $20M / < $10M | same |
| Car limit | $69,674 | $69,883 |
| Instant asset write-off | < $20,000, turnover < $10M | same (made permanent from 1 July 2026) |
| Super guarantee | 12%, $62,500 per quarter | 12%, $270,830 per year (Payday Super: fund must receive it within 7 business days) |
| Resident rates | 0 / 16 / 30 / 37 / 45% | 0 / 15 / 30 / 37 / 45%, plus 2% Medicare |

Sources are in `src/tax-tables.ts`. A date outside these two years is rejected with 422 until a table is added.

## Live test (10 December 2026)

A test instance ran on Cloudflare Workers with real D1, KV, R2, Queues (with a
dead-letter queue), Workers AI and the rate limiter. A test tenant sent 22
transactions over three rounds: purchases, sales, an export, payroll, a no-ABN
contractor, client entertainment, an $88,000 car, a webhook delivery and lines
with no GST treatment for the AI to classify.

**Matched hand calculations**

| Case | Result |
| --- | --- |
| $1,100 purchase with a full tax invoice | 1B $100, G11 $1,100 |
| $2,200 sale, $5,000 export | 1A $200; G1 $7,200, G2 $5,000 |
| Payroll: $5,000 gross, $1,000 withheld | W1 $5,000, W2 $1,000, Payday Super due date |
| $1,000 to a supplier with no ABN | W4 $470 (47%), flagged for review |
| $330 client dinner, no FBT | No GST credit, warning raised |
| $88,000 car | Credit capped at the 2026–27 car limit: $6,353 |
| BAS for Oct–Dec 2026 | Due 1 March 2027 (28 February is a Sunday) |
| Duplicate send, replayed webhook, bad signature, bad key, invalid body | 200 duplicate, 401, 401, 401, 422 |
| Ledger | 59 journal lines, debits minus credits = 0 |
| Audit chain | `/v1/audit/verify` ok across all 22 records |
| Edit a stored transaction in D1 | Refused by the database trigger |
| Dead-letter queue | Empty |

**Found live, fixed and covered by new tests**

1. **Retired AI model.** Llama 3.1 8B was retired on Workers AI on 30 May 2026,
   so the cheap tier silently failed and every line went to the top tier.
   Model failures are now logged, and the models were re-chosen by a live
   comparison: Llama 3.3 70B got 5 of 5 test lines right, while Llama 4 Scout
   called coffee beans and bank fees taxable.
2. **AI could lower GST unreviewed.** One model called a software subscription
   GST-free. A model's answer now stands only when it is the conservative one
   (GST on a sale, no credit on a purchase). Anything that lowers the GST
   payable is marked `AI_LOWERS_GST` and held for review.
3. **GST shown on the tax invoice was ignored.** An invoice showing exactly
   1/11 GST still went to the AI. It is now settled by the rules, at no cost.
4. **Unpaid no-ABN withholding was invisible.** W4 is reported when the
   supplier is paid, so an unpaid one was missing with no explanation. The BAS
   now warns about it.

## Demo

Against any deployed instance, with an API key for a test tenant:

```bash
EDGE_AUDITOR_URL=https://<your-worker>.workers.dev EDGE_AUDITOR_KEY=eak_... pnpm run demo
```

It sends seven sample transactions (a purchase, a sale, a no-ABN contractor,
client entertainment, an $88,000 car, an unclassified line for the AI and a
payroll run), then prints how each was handled, the BAS and the audit-chain
check.

## Known limits (deliberate, documented)

- **Cash basis** attributes the whole transaction on `paidDate`; partial payments must be sent as separate transactions.
- **No-ABN withholding** rounds to the nearest cent; the ATO publishes no specific rounding rule for it. Confirm with your tax agent.
- **Income tax** is brackets plus the 2% Medicare levy, before offsets (LITO) and the low-income Medicare reduction.
- **Business days** include national public holidays only; set each tenant's state holidays in `tenants.state_holidays`.
- **Meal entertainment** (`meal_entertainment`) follows the tenant's FBT election in `tenants.meal_entertainment_method`: `actual` uses each transaction's `fbtApplies` (full credit or none); `fifty_fifty` claims half the GST credit on every meal entertainment line, after business-use apportionment, rounded half up. The election is per FBT year (1 April to 31 March), so change the setting at the year boundary. Other entertainment (`entertainment`: recreation, tickets, holidays) is outside the 50/50 method and always follows `fbtApplies`.
- **`motor_vehicle`** means a car under the car-limit definition (not, e.g., a ute carrying one tonne or more).
- **Full BAS** returns G1–G4, G10, G11, 1A, 1B, W1, W2 and W4. G5, G6 and G9 derive from these; G7 and G13–G20 are not produced.
- **KV is a cache**: a revoked key can work for up to 5 minutes; webhook replay protection is best effort across locations (ingestion is idempotent regardless).
- **Rate limiting** uses the Workers Rate Limiting binding rather than KV counters, because KV writes are not atomic.

## Deploy

```bash
pnpm i
wrangler d1 create edge-auditor              # put the id in wrangler.toml
wrangler kv namespace create CACHE           # put the id in wrangler.toml
wrangler r2 bucket create edge-auditor-audit
wrangler queues create edge-auditor-ingest
wrangler queues create edge-auditor-ingest-dlq
wrangler d1 migrations apply edge-auditor --remote
wrangler secret put WEBHOOK_MASTER_KEY
wrangler secret put OPENROUTER_API_KEY       # optional, with AI_TOP_MODEL set
```

Then add an R2 bucket lock rule on the `audit/` prefix for at least 5 years
(1,827 days) in the dashboard (R2 → bucket → Settings → Bucket lock rules) so
audit records cannot be deleted or overwritten during the retention period.

Create a tenant with SQL (`wrangler d1 execute edge-auditor --remote --command "INSERT INTO tenants ..."`), then a key:

```bash
node scripts/create-api-key.mjs <tenant-id> "label"   # prints the key once and the SQL to register its hash
```

## Develop

```bash
pnpm run check   # typecheck (Worker + tests) and the full test suite
```

Tests run the real migration on SQLite (`node:sqlite`) with in-memory KV/R2/Queue fakes, end to end from HTTP to BAS and audit verification.
