import type { QueueMessage } from "./pipeline";

export interface Env {
  DB: D1Database;
  /** Hot cache: API key lookups and idempotency fast path. Never the source of truth. */
  CACHE: KVNamespace;
  /** Immutable audit records (5-year retention via an R2 bucket lock rule). */
  AUDIT: R2Bucket;
  INGEST: Queue<QueueMessage>;
  AI: Ai;
  /** Workers Rate Limiting binding: per-tenant request limit. */
  RATE_LIMITER: RateLimit;
  /** Secret. Derives each tenant's webhook signing key (HMAC-SHA256). */
  WEBHOOK_MASTER_KEY?: string;
  /** Secret, optional. Lets the top tier call a frontier model through OpenRouter. */
  OPENROUTER_API_KEY?: string;
  /** OpenRouter model id for the top tier, e.g. "anthropic/claude-sonnet-5.5". */
  AI_TOP_MODEL?: string;
  /** Workers AI model for the cheap tier. */
  AI_CHEAP_MODEL?: string;
  /** Workers AI model used as the top tier when no OpenRouter key is set. */
  AI_TOP_FALLBACK_MODEL?: string;
  /** Secret, optional. ABR web services GUID for live ABN and GST checks; without it findings show "ABR Check: Pending API Key". */
  ABR_GUID?: string;
  /** "off" disables the public ABN Lookup fallback used when there is no ABR_GUID. */
  ABR_PUBLIC_LOOKUP?: string;
}
