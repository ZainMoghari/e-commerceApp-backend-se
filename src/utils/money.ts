// PostgreSQL returns numeric(…, 2) as a decimal string.
export function cents(amount: string): bigint {
  const [whole, fraction = ''] = amount.split('.');
  return BigInt(whole) * 100n + BigInt(fraction.padEnd(2, '0'));
}

export function decimal(amountInCents: bigint): string {
  return `${amountInCents / 100n}.${String(amountInCents % 100n).padStart(2, '0')}`;
}

