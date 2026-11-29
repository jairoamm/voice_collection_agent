/** Money is always handled in integer cents to avoid floating point drift. */
export type Cents = number;

export function formatUsd(cents: Cents): string {
  return new Intl.NumberFormat("en-US", { style: "currency", currency: "USD" }).format(cents / 100);
}

export function centsToDollars(cents: Cents): number {
  return Math.round(cents) / 100;
}

/** Splits a total into n installments that add up exactly; the first installment absorbs the remainder. */
export function splitCents(total: Cents, parts: number): Cents[] {
  if (!Number.isInteger(total) || total < 0) throw new Error(`Invalid total: ${total}`);
  if (!Number.isInteger(parts) || parts < 1) throw new Error(`Invalid parts: ${parts}`);
  const base = Math.floor(total / parts);
  const remainder = total - base * parts;
  return Array.from({ length: parts }, (_, i) => (i === 0 ? base + remainder : base));
}
