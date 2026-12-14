import { LedgerError } from './errors.ts';

// Money is always a bigint count of minor units (cents, pence, yen). No floats
// anywhere: they are the easiest way to lose determinism.

/** Decimal places per currency. Add a line to support another one. */
const DECIMALS = { USD: 2, EUR: 2, GBP: 2, JPY: 0 } as const;

export type Currency = keyof typeof DECIMALS;
export const CURRENCIES = Object.keys(DECIMALS) as Currency[];

export function isCurrency(value: unknown): value is Currency {
  return typeof value === 'string' && Object.hasOwn(DECIMALS, value);
}

/** "12.3" USD -> 1230n. Refuses more decimals than the currency has. */
export function parseAmount(text: string, currency: Currency): bigint {
  const decimals = DECIMALS[currency];
  const match = /^(\d{1,15})(?:\.(\d+))?$/.exec(text);
  const fraction = match?.[2] ?? '';
  if (!match || fraction.length > decimals) {
    throw new LedgerError(
      'invalid',
      'bad_amount',
      `"${text}" is not a valid ${currency} amount (a plain decimal string, at most ${decimals} decimal places)`,
    );
  }
  return BigInt(match[1] + fraction.padEnd(decimals, '0'));
}

/** 1230n USD -> "12.30" */
export function formatAmount(minor: bigint, currency: Currency): string {
  const decimals = DECIMALS[currency];
  const sign = minor < 0n ? '-' : '';
  const digits = (minor < 0n ? -minor : minor).toString().padStart(decimals + 1, '0');
  if (decimals === 0) return sign + digits;
  return `${sign}${digits.slice(0, -decimals)}.${digits.slice(-decimals)}`;
}

/** Checks an FX rate and strips redundant zeros, so "01.50" and "1.5" are the same rate. */
export function canonicalRate(text: string): string {
  const match = /^(\d{1,9})(?:\.(\d{1,12}))?$/.exec(text);
  if (!match || /^[0.]+$/.test(text)) {
    throw new LedgerError('invalid', 'bad_rate', `"${text}" is not a valid rate (a positive decimal string)`);
  }
  const whole = BigInt(match[1]!).toString();
  const fraction = (match[2] ?? '').replace(/0+$/, '');
  return fraction ? `${whole}.${fraction}` : whole;
}

/** Converts using `rate` = units of `to` per one unit of `from`. */
export function convert(minor: bigint, from: Currency, to: Currency, rate: string): bigint {
  const [whole, fraction = ''] = rate.split('.');
  const scaledRate = BigInt(whole + fraction);
  return mulDiv(
    minor,
    scaledRate * 10n ** BigInt(DECIMALS[to]),
    10n ** BigInt(fraction.length + DECIMALS[from]),
  );
}

/**
 * value * numerator / denominator, rounded half up. Inputs must not be negative.
 *
 * Half up, not half even: refunds rely on round(x + n) === round(x) + n for
 * whole n, which half even breaks (0.5 -> 0 but 1.5 -> 2).
 */
export function mulDiv(value: bigint, numerator: bigint, denominator: bigint): bigint {
  return (2n * value * numerator + denominator) / (2n * denominator);
}
