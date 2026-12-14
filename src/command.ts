import { LedgerError } from './errors.ts';
import { canonicalRate, formatAmount, isCurrency, parseAmount } from './money.ts';
import type { Currency } from './money.ts';

// Amounts and rates stay decimal strings in commands, in canonical form, so a
// command is plain JSON and two equal commands always serialise to equal bytes.

export type Command =
  | { type: 'account.open'; seller: string; currency: Currency; feeBps: number }
  | { type: 'fx.rate'; base: Currency; quote: Currency; rate: string }
  | { type: 'payment'; paymentId: string; seller: string; amount: string; currency: Currency }
  | { type: 'refund'; paymentId: string; amount: string; currency: Currency }
  | { type: 'hold.place'; holdId: string; seller: string; amount: string; currency: Currency }
  | { type: 'hold.release'; holdId: string };

export interface Submission {
  idempotencyKey: string;
  command: Command;
}

/** Turns untrusted JSON into a canonical command, or throws an `invalid` LedgerError. */
export function parseSubmission(input: unknown): Submission {
  if (typeof input !== 'object' || input === null || Array.isArray(input)) {
    throw invalid('expected a JSON object');
  }
  const fields = new Fields(input as Record<string, unknown>);
  const idempotencyKey = fields.text('idempotencyKey', /^[\x21-\x7e]{1,128}$/);
  const command = parseCommand(fields);
  fields.rejectUnknown();
  return { idempotencyKey, command };
}

function parseCommand(fields: Fields): Command {
  const type = fields.take('type');
  switch (type) {
    case 'account.open':
      return { type, seller: fields.id('seller'), currency: fields.currency('currency'), feeBps: fields.bps('feeBps') };
    case 'fx.rate': {
      const base = fields.currency('base');
      const quote = fields.currency('quote');
      if (base === quote) throw invalid('"base" and "quote" must differ');
      return { type, base, quote, rate: canonicalRate(fields.text('rate')) };
    }
    case 'payment':
      return { type, paymentId: fields.id('paymentId'), seller: fields.id('seller'), ...fields.money() };
    case 'refund':
      return { type, paymentId: fields.id('paymentId'), ...fields.money() };
    case 'hold.place':
      return { type, holdId: fields.id('holdId'), seller: fields.id('seller'), ...fields.money() };
    case 'hold.release':
      return { type, holdId: fields.id('holdId') };
    default:
      throw invalid(`unknown "type": ${JSON.stringify(type)}`);
  }
}

class Fields {
  readonly #source: Record<string, unknown>;
  readonly #seen = new Set<string>();

  constructor(source: Record<string, unknown>) {
    this.#source = source;
  }

  take(name: string): unknown {
    this.#seen.add(name);
    return Object.hasOwn(this.#source, name) ? this.#source[name] : undefined;
  }

  text(name: string, pattern = /^.{1,128}$/): string {
    const value = this.take(name);
    if (typeof value !== 'string' || !pattern.test(value)) {
      throw invalid(`"${name}" must be a string matching ${pattern.source}`);
    }
    return value;
  }

  // No colons: account names use them as separators.
  id(name: string): string {
    return this.text(name, /^[A-Za-z0-9_-]{1,64}$/);
  }

  currency(name: string): Currency {
    const value = this.take(name);
    if (!isCurrency(value)) throw invalid(`"${name}" is not a supported currency: ${JSON.stringify(value)}`);
    return value;
  }

  bps(name: string): number {
    const value = this.take(name);
    if (typeof value !== 'number' || !Number.isInteger(value) || value < 0 || value > 10_000) {
      throw invalid(`"${name}" must be a whole number of basis points from 0 to 10000`);
    }
    return value;
  }

  money(): { amount: string; currency: Currency } {
    const currency = this.currency('currency');
    const minor = parseAmount(this.text('amount'), currency);
    if (minor === 0n) throw invalid('"amount" must be greater than zero');
    return { amount: formatAmount(minor, currency), currency };
  }

  /** A misspelt optional-looking field should fail loudly, not be dropped. */
  rejectUnknown(): void {
    const unknown = Object.keys(this.#source).filter((name) => !this.#seen.has(name));
    if (unknown.length > 0) throw invalid(`unknown field(s): ${unknown.join(', ')}`);
  }
}

function invalid(message: string): LedgerError {
  return new LedgerError('invalid', 'bad_request', message);
}
