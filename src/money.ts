// Money is always an integer number of cents. Floats never touch an amount:
// division goes through BigInt so results are exact before rounding.

export type Cents = number;

export class MoneyError extends Error {
  override name = "MoneyError";
}

/** Throws unless `n` is a safe integer (an exact cent amount). */
export function assertCents(n: number, label = "amount"): asserts n is Cents {
  if (!Number.isSafeInteger(n)) throw new MoneyError(`${label} must be an integer number of cents, got ${n}`);
}

/**
 * num / den rounded to the nearest integer, halves away from zero.
 * The ATO rounds GST "to the nearest cent, rounding 0.5 cents up"; away from
 * zero keeps a decreasing adjustment the exact mirror of its original sale.
 */
export function divRoundHalfUp(num: number, den: number): number {
  assertCents(num, "numerator");
  if (!Number.isSafeInteger(den) || den === 0) throw new MoneyError(`denominator must be a non-zero integer, got ${den}`);
  let n = BigInt(num);
  let d = BigInt(den);
  if (d < 0n) {
    n = -n;
    d = -d;
  }
  const negative = n < 0n;
  const abs = negative ? -n : n;
  const q = abs / d;
  const r = abs % d;
  const rounded = r * 2n >= d ? q + 1n : q;
  return Number(negative ? -rounded : rounded);
}

/** amount × basisPoints / 10,000, rounded half up (e.g. 4700 bps = 47%). */
export function applyBps(amount: Cents, basisPoints: number): Cents {
  assertCents(amount);
  if (!Number.isSafeInteger(basisPoints)) throw new MoneyError(`basis points must be an integer, got ${basisPoints}`);
  const product = BigInt(amount) * BigInt(basisPoints);
  if (product > BigInt(Number.MAX_SAFE_INTEGER) || product < BigInt(Number.MIN_SAFE_INTEGER)) {
    // Do the division in BigInt to stay exact for very large amounts.
    const d = 10_000n;
    const neg = product < 0n;
    const abs = neg ? -product : product;
    const q = abs / d + ((abs % d) * 2n >= d ? 1n : 0n);
    return Number(neg ? -q : q);
  }
  return divRoundHalfUp(Number(product), 10_000);
}

/** Parses "1234.5", "-0.07", "1,234.56" into cents without floating point. */
export function parseDollars(input: string): Cents {
  const s = input.trim().replace(/,/g, "");
  const m = /^(-)?(\d+)(?:\.(\d{1,2}))?$/.exec(s);
  if (!m) throw new MoneyError(`not a dollar amount with at most 2 decimals: "${input}"`);
  const cents = BigInt(m[2]!) * 100n + BigInt((m[3] ?? "").padEnd(2, "0") || "0");
  const value = m[1] ? -cents : cents;
  if (value > BigInt(Number.MAX_SAFE_INTEGER) || value < BigInt(Number.MIN_SAFE_INTEGER)) {
    throw new MoneyError(`amount out of range: "${input}"`);
  }
  return Number(value);
}

/** Formats cents as "-1,234.56". */
export function formatCents(c: Cents): string {
  assertCents(c);
  const neg = c < 0;
  const abs = Math.abs(c);
  const dollars = Math.floor(abs / 100).toLocaleString("en-AU");
  return `${neg ? "-" : ""}${dollars}.${String(abs % 100).padStart(2, "0")}`;
}

/** BAS labels are reported in whole dollars with cents dropped (not rounded). */
export function wholeDollars(c: Cents): number {
  assertCents(c);
  return Math.trunc(c / 100);
}

export function sumCents(values: readonly Cents[]): Cents {
  let total = 0;
  for (const v of values) {
    assertCents(v);
    total += v;
  }
  assertCents(total, "sum");
  return total;
}
