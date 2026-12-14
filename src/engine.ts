import { createHash } from 'node:crypto';
import type { Command } from './command.ts';
import { LedgerError } from './errors.ts';
import { convert, formatAmount, mulDiv, parseAmount } from './money.ts';
import type { Currency } from './money.ts';

// The pure core. No clock, randomness, I/O or SQL in this file: state is a
// function of the event list and nothing else.
//
//   decide(state, command) -> postings   may reject; never changes state
//   apply(state, event)                  trusts the recorded postings
//
// Replay only calls apply, so a recorded event keeps its meaning even if the
// fee or FX logic in decide changes later.

/** Positive adds to the account, negative takes from it. */
export interface Posting {
  account: string;
  currency: Currency;
  amount: bigint;
}

export interface LedgerEvent {
  seq: number;
  idempotencyKey: string;
  /** When it was recorded. Informational: no balance depends on it. */
  at: string;
  command: Command;
  postings: Posting[];
}

interface Seller {
  currency: Currency;
  feeBps: number;
}

interface Payment {
  seller: string;
  currency: Currency;
  amount: bigint;
  /** What the payment was worth in the seller's currency, fee included. */
  settled: bigint;
  fee: bigint;
  /** Refunded so far, in the payment's currency. */
  refunded: bigint;
}

interface Hold {
  seller: string;
  currency: Currency;
  amount: bigint;
  released: boolean;
}

export interface State {
  seq: number;
  balances: Map<string, Posting>;
  sellers: Map<string, Seller>;
  rates: Map<string, string>;
  payments: Map<string, Payment>;
  holds: Map<string, Hold>;
}

export interface Balance {
  account: string;
  currency: Currency;
  amount: string;
}

/** The outside world. Goes negative as buyers' money comes in. */
export const BUYERS = 'external:buyers';
export const FEES = 'platform:fees';
/** The platform's open currency position from converting payments. */
export const FX = 'platform:fx';
export const available = (seller: string): string => `seller:${seller}:available`;
export const held = (seller: string): string => `seller:${seller}:held`;

export function emptyState(): State {
  return {
    seq: 0,
    balances: new Map(),
    sellers: new Map(),
    rates: new Map(),
    payments: new Map(),
    holds: new Map(),
  };
}

export function decide(state: State, command: Command): Posting[] {
  const postings = propose(state, command).filter((posting) => posting.amount !== 0n);
  assertBalanced(postings);
  return postings;
}

function propose(state: State, command: Command): Posting[] {
  switch (command.type) {
    case 'account.open':
      if (state.sellers.has(command.seller)) throw rejected('seller_exists', `seller ${command.seller} is already open`);
      return [];

    case 'fx.rate':
      return [];

    case 'payment': {
      const seller = findSeller(state, command.seller);
      if (state.payments.has(command.paymentId)) {
        throw rejected('payment_exists', `payment ${command.paymentId} already exists`);
      }
      const amount = parseAmount(command.amount, command.currency);
      const settled = settle(state, amount, command.currency, seller.currency);
      const fee = mulDiv(settled, BigInt(seller.feeBps), 10_000n);
      return [
        { account: BUYERS, currency: command.currency, amount: -amount },
        ...exchange(command.currency, amount, seller.currency, settled),
        { account: available(command.seller), currency: seller.currency, amount: settled - fee },
        { account: FEES, currency: seller.currency, amount: fee },
      ];
    }

    case 'refund': {
      const payment = state.payments.get(command.paymentId);
      if (!payment) throw rejected('payment_not_found', `no payment ${command.paymentId}`);
      requireCurrency(command.currency, payment.currency);
      const amount = parseAmount(command.amount, command.currency);
      const left = payment.amount - payment.refunded;
      if (amount > left) {
        throw rejected('refund_too_large', `only ${formatAmount(left, payment.currency)} ${payment.currency} is left to refund`);
      }
      // A refund unwinds the original payment at its original rate and gives
      // the fee back pro rata. Working from running totals, not from each
      // refund alone, means rounding never accumulates: once everything is
      // refunded, exactly the original postings have been reversed.
      const before = unwound(payment, payment.refunded);
      const after = unwound(payment, payment.refunded + amount);
      const settled = after.settled - before.settled;
      const fee = after.fee - before.fee;
      const { currency } = findSeller(state, payment.seller);
      return [
        { account: BUYERS, currency: payment.currency, amount },
        ...exchange(payment.currency, -amount, currency, -settled),
        // May take the seller below zero, e.g. while funds are on hold. The
        // buyer is still owed the money.
        { account: available(payment.seller), currency, amount: -(settled - fee) },
        { account: FEES, currency, amount: -fee },
      ];
    }

    case 'hold.place': {
      const seller = findSeller(state, command.seller);
      if (state.holds.has(command.holdId)) throw rejected('hold_exists', `hold ${command.holdId} already exists`);
      requireCurrency(command.currency, seller.currency);
      const amount = parseAmount(command.amount, command.currency);
      const free = balanceOf(state, available(command.seller), seller.currency);
      if (amount > free) {
        throw rejected('insufficient_funds', `only ${formatAmount(free, seller.currency)} ${seller.currency} is available`);
      }
      return transfer(available(command.seller), held(command.seller), seller.currency, amount);
    }

    case 'hold.release': {
      const hold = state.holds.get(command.holdId);
      if (!hold) throw rejected('hold_not_found', `no hold ${command.holdId}`);
      if (hold.released) throw rejected('hold_released', `hold ${command.holdId} was already released`);
      return transfer(held(hold.seller), available(hold.seller), hold.currency, hold.amount);
    }
  }
}

export function apply(state: State, event: LedgerEvent): void {
  if (event.seq !== state.seq + 1) throw new Error(`expected event ${state.seq + 1}, got ${event.seq}`);
  assertBalanced(event.postings);

  for (const { account, currency, amount } of event.postings) {
    const key = balanceKey(account, currency);
    const balance = state.balances.get(key);
    if (balance) balance.amount += amount;
    else state.balances.set(key, { account, currency, amount });
  }

  const { command } = event;
  switch (command.type) {
    case 'account.open':
      state.sellers.set(command.seller, { currency: command.currency, feeBps: command.feeBps });
      break;
    case 'fx.rate':
      state.rates.set(pair(command.base, command.quote), command.rate);
      break;
    case 'payment': {
      const fee = postedTo(event, FEES);
      state.payments.set(command.paymentId, {
        seller: command.seller,
        currency: command.currency,
        amount: parseAmount(command.amount, command.currency),
        settled: postedTo(event, available(command.seller)) + fee,
        fee,
        refunded: 0n,
      });
      break;
    }
    case 'refund':
      state.payments.get(command.paymentId)!.refunded += parseAmount(command.amount, command.currency);
      break;
    case 'hold.place':
      state.holds.set(command.holdId, {
        seller: command.seller,
        currency: command.currency,
        amount: parseAmount(command.amount, command.currency),
        released: false,
      });
      break;
    case 'hold.release':
      state.holds.get(command.holdId)!.released = true;
      break;
  }
  state.seq = event.seq;
}

export function balanceOf(state: State, account: string, currency: Currency): bigint {
  return state.balances.get(balanceKey(account, currency))?.amount ?? 0n;
}

/**
 * Balances in a fixed order. With `account`, only that account and those below
 * it: "seller:s1" covers "seller:s1:available" and "seller:s1:held".
 */
export function listBalances(state: State, account?: string): Balance[] {
  return [...state.balances.entries()]
    .filter(([, row]) => account === undefined || row.account === account || row.account.startsWith(`${account}:`))
    // Compare code units. localeCompare depends on the machine's ICU data.
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
    .map(([, row]) => ({
      account: row.account,
      currency: row.currency,
      amount: formatAmount(row.amount, row.currency),
    }));
}

/** The canonical bytes of every balance. "Byte-identical" means this string. */
export function serializeBalances(state: State): string {
  return listBalances(state)
    .map((row) => `${row.account}\t${row.currency}\t${row.amount}\n`)
    .join('');
}

export function digest(state: State): string {
  return createHash('sha256').update(serializeBalances(state)).digest('hex');
}

/** The sum of all balances per currency. Every value must be zero. */
export function trialBalance(state: State): Map<Currency, bigint> {
  return sumByCurrency(state.balances.values());
}

function assertBalanced(postings: Posting[]): void {
  for (const [currency, sum] of sumByCurrency(postings)) {
    if (sum !== 0n) throw new Error(`postings do not sum to zero: ${currency} is off by ${sum}`);
  }
}

function sumByCurrency(postings: Iterable<Posting>): Map<Currency, bigint> {
  const sums = new Map<Currency, bigint>();
  for (const { currency, amount } of postings) sums.set(currency, (sums.get(currency) ?? 0n) + amount);
  return sums;
}

function settle(state: State, amount: bigint, from: Currency, to: Currency): bigint {
  if (from === to) return amount;
  const rate = state.rates.get(pair(from, to));
  if (!rate) throw rejected('no_rate', `no ${pair(from, to)} rate has been recorded`);
  const settled = convert(amount, from, to, rate);
  if (settled === 0n) throw rejected('amount_too_small', `that is worth less than the smallest unit of ${to}`);
  return settled;
}

/** Moves value through the platform's FX account so each currency balances by itself. */
function exchange(from: Currency, amountIn: bigint, to: Currency, amountOut: bigint): Posting[] {
  if (from === to) return [];
  return [
    { account: FX, currency: from, amount: amountIn },
    { account: FX, currency: to, amount: -amountOut },
  ];
}

function unwound(payment: Payment, refunded: bigint): { settled: bigint; fee: bigint } {
  const settled = mulDiv(payment.settled, refunded, payment.amount);
  return { settled, fee: mulDiv(payment.fee, settled, payment.settled) };
}

function transfer(from: string, to: string, currency: Currency, amount: bigint): Posting[] {
  return [
    { account: from, currency, amount: -amount },
    { account: to, currency, amount },
  ];
}

function postedTo(event: LedgerEvent, account: string): bigint {
  return event.postings.reduce((sum, posting) => (posting.account === account ? sum + posting.amount : sum), 0n);
}

function findSeller(state: State, id: string): Seller {
  const seller = state.sellers.get(id);
  if (!seller) throw rejected('seller_not_found', `no seller ${id}`);
  return seller;
}

function requireCurrency(actual: Currency, expected: Currency): void {
  if (actual !== expected) throw rejected('wrong_currency', `expected ${expected}, got ${actual}`);
}

const balanceKey = (account: string, currency: Currency): string => `${account} ${currency}`;
const pair = (base: Currency, quote: Currency): string => `${base}/${quote}`;

function rejected(code: string, message: string): LedgerError {
  return new LedgerError('rejected', code, message);
}
