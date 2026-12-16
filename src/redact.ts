// Scrubs bank and tax identifiers out of free text before it is logged or
// sent to a model. Neither a log line nor a GST classification needs a BSB,
// an account number, a card number or a TFN, so they never leave the Worker.
//
// ABNs are kept: they are public, and the audit needs them.
// Patterns are deliberately keyed (a "BSB", "acc", "TFN" label nearby) or
// checksum-validated (TFN, card), so ordinary numbers such as invoice
// numbers, quantities and amounts survive.

const TFN_WEIGHTS = [1, 4, 3, 7, 5, 8, 6, 9, 10] as const;

/** Tax file number checksum: weighted sum of the 9 digits divisible by 11. */
export function isTfn(digits: string): boolean {
  if (!/^\d{9}$/.test(digits)) return false;
  let sum = 0;
  for (let i = 0; i < 9; i++) sum += Number(digits[i]) * TFN_WEIGHTS[i]!;
  return sum % 11 === 0;
}

/** Luhn check for card numbers. */
export function isLuhn(digits: string): boolean {
  if (!/^\d{13,19}$/.test(digits)) return false;
  let sum = 0;
  for (let i = 0; i < digits.length; i++) {
    let d = Number(digits[digits.length - 1 - i]);
    if (i % 2 === 1) {
      d *= 2;
      if (d > 9) d -= 9;
    }
    sum += d;
  }
  return sum % 10 === 0;
}

const DIGITS = (s: string) => s.replace(/[\s-]/g, "");

const RULES: ReadonlyArray<[RegExp, (m: string, ...g: string[]) => string]> = [
  // "TFN 123 456 782" / "tax file number: 123456782": always, whatever the checksum.
  [/\b(t\.?f\.?n\.?|tax file (?:no\.?|number))(\s*[:#]?\s*)\d{3}[\s-]?\d{3}[\s-]?\d{2,3}\b/gi, (_m, label: string, sep: string) => `${label}${sep}[TFN]`],
  // "BSB 062-000" / "BSB: 062000".
  [/\b(bsb)(\s*(?:no\.?|number)?\s*[:#]?\s*)\d{3}[\s-]?\d{3}\b/gi, (_m, label: string, sep: string) => `${label}${sep}[BSB]`],
  // "Acc 1234 5678" / "account number: 12345678" / "A/C 123456".
  [/\b(acc(?:oun)?t?\.?|a\/c)(\s*(?:no\.?|number|#)?\s*[:#]?\s*)\d[\d\s-]{4,14}\d\b/gi, (_m, label: string, sep: string) => `${label}${sep}[ACCOUNT]`],
  // Unlabelled "062-000 12345678": a BSB followed by an account number.
  [/\b\d{3}-\d{3}\s+\d{6,10}\b/g, () => "[BSB] [ACCOUNT]"],
  // Card numbers (13–19 digits, spaced or dashed) that pass Luhn.
  [/\b\d(?:[\s-]?\d){12,18}\b/g, (m: string) => (isLuhn(DIGITS(m)) ? "[CARD]" : m)],
  // Any other 9-digit number (spaced 3-3-3 or solid) that passes the TFN checksum.
  [/\b\d{3}[\s-]?\d{3}[\s-]?\d{3}\b/g, (m: string) => (isTfn(DIGITS(m)) ? "[TFN]" : m)],
];

export function scrub(text: string): string {
  let out = text;
  for (const [re, fn] of RULES) out = out.replace(re, fn as (substring: string, ...args: unknown[]) => string);
  return out;
}

/** JSON.stringify with every string value scrubbed: for structured log lines. */
export function safeLog(entry: Record<string, unknown>): string {
  return JSON.stringify(entry, (_k, v: unknown) => (typeof v === "string" ? scrub(v) : v));
}
