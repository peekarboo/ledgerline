import { available, balanceOf } from './engine.ts';
import type { Ledger } from './ledger.ts';
import { CURRENCIES, formatAmount } from './money.ts';
import type { Currency } from './money.ts';

// Simulates a week of marketplace traffic. The same options always give the
// same events: a seeded generator, simulated timestamps, and no Math functions
// whose precision is up to the platform.

export interface SeedOptions {
  sellers?: number;
  /** Total events, including opening accounts and publishing rates. */
  events?: number;
  seed?: number;
}

export interface SeedSummary {
  events: number;
  /** Commands sent a second time, as a client does after a timeout. */
  retries: number;
  byType: Record<string, number>;
}

const HOUR = 3_600_000;
const WEEK_START = Date.UTC(2026, 0, 5); // a Monday
const RATE_INTERVAL = 6 * HOUR;
const RATE_ROUNDS = (7 * 24 * HOUR) / RATE_INTERVAL;
const PAIRS = CURRENCIES.flatMap((base) =>
  CURRENCIES.filter((quote) => quote !== base).map((quote) => ({ base, quote })),
);

/** How busy each hour of the day is (UTC), relative to the others. */
const HOURLY_WEIGHT = [2, 1, 1, 1, 1, 2, 4, 6, 8, 9, 10, 10, 11, 10, 9, 9, 10, 11, 13, 14, 13, 10, 6, 4];

export function seedWeek(ledger: Ledger, options: SeedOptions = {}): SeedSummary {
  const { sellers: sellerCount = 1_000, events = 50_000, seed = 1 } = options;
  const trafficCount = events - sellerCount - RATE_ROUNDS * PAIRS.length;
  if (sellerCount < 1 || trafficCount < 0) {
    throw new Error(`need at least 1 seller and ${sellerCount + RATE_ROUNDS * PAIRS.length} events`);
  }
  if (ledger.state.seq > 0) throw new Error('refusing to seed a ledger that already has events');

  const random = mulberry32(seed);
  const int = (min: number, max: number): number => min + Math.floor(random() * (max - min + 1));
  const pick = <T>(items: readonly T[]): T => items[int(0, items.length - 1)]!;
  const summary: SeedSummary = { events: 0, retries: 0, byType: {} };

  let nextKey = 1;
  const submit = (at: number, type: string, fields: object): void => {
    const request = { idempotencyKey: `seed-${nextKey++}`, type, ...fields };
    const timestamp = new Date(at).toISOString();
    ledger.submit(request, timestamp);
    summary.events++;
    summary.byType[type] = (summary.byType[type] ?? 0) + 1;
    if (random() < 0.01) {
      ledger.submit(request, timestamp);
      summary.retries++;
    }
  };

  // Millionths of each currency per US dollar. Drifts a little every round.
  const perDollar: Record<Currency, number> = { USD: 1_000_000, EUR: 920_000, GBP: 790_000, JPY: 150_000_000 };
  const publishRates = (at: number): void => {
    for (const currency of CURRENCIES) {
      if (currency !== 'USD') perDollar[currency] += Math.trunc((perDollar[currency] * int(-30, 30)) / 10_000);
    }
    for (const { base, quote } of PAIRS) {
      const scaled = (BigInt(perDollar[quote]) * 100_000_000n) / BigInt(perDollar[base]);
      const digits = scaled.toString().padStart(9, '0');
      submit(at, 'fx.rate', { base, quote, rate: `${digits.slice(0, -8)}.${digits.slice(-8)}` });
    }
  };

  const sellers = Array.from({ length: sellerCount }, (_, i) => ({
    id: `s${String(i + 1).padStart(4, '0')}`,
    currency: pick(CURRENCIES),
  }));
  for (const { id, currency } of sellers) {
    submit(WEEK_START, 'account.open', { seller: id, currency, feeBps: pick([250, 290, 500, 1000]) });
  }
  // Squaring skews towards the start of the list: a few sellers get most orders.
  const pickSeller = () => sellers[Math.floor(random() ** 2 * sellers.length)]!;

  const refundable: { paymentId: string; currency: Currency; left: number }[] = [];
  const openHolds: string[] = [];
  let payments = 0;
  let holds = 0;

  const pay = (at: number): void => {
    const seller = pickSeller();
    const currency = random() < 0.75 ? seller.currency : pick(CURRENCIES);
    const paymentId = `p${++payments}`;
    const amount = 300 + Math.floor(random() ** 2 * 25_000);
    submit(at, 'payment', { paymentId, seller: seller.id, currency, amount: formatAmount(BigInt(amount), currency) });
    refundable.push({ paymentId, currency, left: amount });
  };

  const refund = (at: number): boolean => {
    if (refundable.length === 0) return false;
    const index = int(0, refundable.length - 1);
    const payment = refundable[index]!;
    const amount = random() < 0.7 ? payment.left : int(1, payment.left);
    submit(at, 'refund', {
      paymentId: payment.paymentId,
      currency: payment.currency,
      amount: formatAmount(BigInt(amount), payment.currency),
    });
    payment.left -= amount;
    if (payment.left === 0) removeAt(refundable, index);
    return true;
  };

  const placeHold = (at: number): boolean => {
    const { id, currency } = pickSeller();
    const amount = (balanceOf(ledger.state, available(id), currency) * BigInt(int(1, 10))) / 100n;
    if (amount <= 0n) return false;
    const holdId = `h${++holds}`;
    submit(at, 'hold.place', { holdId, seller: id, currency, amount: formatAmount(amount, currency) });
    openHolds.push(holdId);
    return true;
  };

  const releaseHold = (at: number): boolean => {
    if (openHolds.length === 0) return false;
    submit(at, 'hold.release', { holdId: removeAt(openHolds, int(0, openHolds.length - 1)) });
    return true;
  };

  const hours = HOURLY_WEIGHT.flatMap((weight, hour) => Array<number>(weight).fill(hour));
  const times = Array.from(
    { length: trafficCount },
    () => WEEK_START + (int(0, 6) * 24 + pick(hours)) * HOUR + int(0, HOUR - 1),
  ).sort((a, b) => a - b);

  let round = 0;
  const publishRatesUntil = (time: number): void => {
    for (; round < RATE_ROUNDS && WEEK_START + round * RATE_INTERVAL <= time; round++) {
      publishRates(WEEK_START + round * RATE_INTERVAL);
    }
  };
  for (const at of times) {
    publishRatesUntil(at);
    const roll = random();
    const done =
      roll < 0.08 ? refund(at) : roll < 0.13 ? placeHold(at) : roll < 0.17 ? releaseHold(at) : false;
    if (!done) pay(at);
  }
  publishRatesUntil(Infinity);
  return summary;
}

/** Removes and returns one item in O(1); the order of the rest doesn't matter. */
function removeAt<T>(items: T[], index: number): T {
  const removed = items[index]!;
  const last = items.pop()!;
  if (index < items.length) items[index] = last;
  return removed;
}

/** A small seeded generator returning numbers in [0, 1). Integer maths, so portable. */
function mulberry32(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = state;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4_294_967_296;
  };
}
