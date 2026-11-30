// Money is whole cents everywhere (the API's rule). Never floats for amounts:
// 0.1 + 0.2 !== 0.3 in JavaScript.

const usd = new Intl.NumberFormat('en-US', { style: 'currency', currency: 'USD' });

/** 129900 -> "$1,299.00" (display only; dividing for display is fine). */
export function formatCents(cents: number): string {
  return usd.format(cents / 100);
}

/** "12.34" -> 1234, "12" -> 1200, "12.3" -> 1230; anything else -> null. Parsed as text, no floating point. */
export function parseDollars(input: string): number | null {
  const m = /^\s*(\d{1,7})(?:\.(\d{1,2}))?\s*$/.exec(input);
  if (!m) return null;
  const cents = Number(m[1]) * 100 + Number((m[2] ?? '').padEnd(2, '0'));
  return cents >= 1 && cents <= 100_000_000 ? cents : null;
}
