// Generates an API key for a tenant and prints the SQL to register it.
// The full key is printed once; only its SHA-256 hash goes into the database.
//
//   node scripts/create-api-key.mjs <tenant-id> [label]
//   wrangler d1 execute edge-auditor --remote --command "<printed SQL>"

import { createHash, randomBytes } from "node:crypto";

const [tenantId, label = ""] = process.argv.slice(2);
if (!tenantId || !/^[A-Za-z0-9_-]{1,64}$/.test(tenantId)) {
  console.error("usage: node scripts/create-api-key.mjs <tenant-id> [label]");
  process.exit(1);
}

const keyId = randomBytes(8).toString("hex");
const secret = randomBytes(32).toString("base64url");
const hash = createHash("sha256").update(secret).digest("hex");
const q = (s) => `'${s.replace(/'/g, "''")}'`;

console.log(`API key (store it now, it is not recoverable):\n  eak_${keyId}_${secret}\n`);
console.log("SQL:");
console.log(
  `INSERT INTO api_keys (key_id, tenant_id, secret_hash, label, created_at) VALUES (${q(keyId)}, ${q(tenantId)}, ${q(hash)}, ${q(label)}, ${q(new Date().toISOString())});`,
);
