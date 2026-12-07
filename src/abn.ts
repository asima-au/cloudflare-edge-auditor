// Australian Business Number checksum (ABR "format" check):
// subtract 1 from the first digit, weight the 11 digits by
// 10,1,3,5,7,9,11,13,15,17,19, and the sum must be divisible by 89.
// A valid checksum proves the number is well-formed, not that it is active:
// use ABN Lookup for registration and GST status.

const WEIGHTS = [10, 1, 3, 5, 7, 9, 11, 13, 15, 17, 19] as const;

export function normalizeAbn(input: string): string {
  return input.replace(/[\s-]/g, "");
}

export function isValidAbn(input: string | null | undefined): boolean {
  if (!input) return false;
  const abn = normalizeAbn(input);
  if (!/^\d{11}$/.test(abn)) return false;
  if (abn[0] === "0") return false;
  let sum = 0;
  for (let i = 0; i < 11; i++) {
    const digit = Number(abn[i]) - (i === 0 ? 1 : 0);
    sum += digit * WEIGHTS[i]!;
  }
  return sum % 89 === 0;
}

/** "51824753556" → "51 824 753 556" */
export function formatAbn(input: string): string {
  const abn = normalizeAbn(input);
  return `${abn.slice(0, 2)} ${abn.slice(2, 5)} ${abn.slice(5, 8)} ${abn.slice(8)}`;
}
