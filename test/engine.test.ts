import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { Ledger } from '../src/ledger.ts';
import { listBalances } from '../src/engine.ts';
import { convert, formatAmount, parseAmount } from '../src/money.ts';
import { memoryLedger } from './helpers.ts';

const balances = (ledger: Ledger): Record<string, string> =>
  Object.fromEntries(listBalances(ledger.state).map((row) => [`${row.account} ${row.currency}`, row.amount]));

test('amounts parse and format exactly', () => {
  assert.equal(parseAmount('12.3', 'USD'), 1230n);
  assert.equal(parseAmount('500', 'JPY'), 500n);
  assert.equal(formatAmount(-5n, 'USD'), '-0.05');
  assert.equal(formatAmount(500n, 'JPY'), '500');
  for (const [text, currency] of [['1.234', 'USD'], ['1.5', 'JPY'], ['-1', 'USD'], ['1e3', 'USD'], ['', 'USD']] as const) {
    assert.throws(() => parseAmount(text, currency), { code: 'bad_amount' }, text);
  }
});

test('conversion respects each currency\'s decimals and rounds half up', () => {
  assert.equal(convert(1_000n, 'USD', 'JPY', '150.25'), 1503n); // 1502.5 yen
  assert.equal(convert(1_500n, 'JPY', 'USD', '0.0067'), 1005n);
});

test('a payment splits between the seller and the platform fee', (t) => {
  const { ledger, post } = memoryLedger(t);
  post({ type: 'account.open', seller: 's1', currency: 'USD', feeBps: 290 });
  post({ type: 'payment', paymentId: 'p1', seller: 's1', amount: '100.00', currency: 'USD' });
  assert.deepEqual(balances(ledger), {
    'external:buyers USD': '-100.00',
    'platform:fees USD': '2.90',
    'seller:s1:available USD': '97.10',
  });
});

test('a cross-currency payment needs a rate, and uses the latest one', (t) => {
  const { ledger, post } = memoryLedger(t);
  post({ type: 'account.open', seller: 's1', currency: 'EUR', feeBps: 1000 });
  const payment = { type: 'payment', paymentId: 'p1', seller: 's1', amount: '100.00', currency: 'USD' };
  assert.throws(() => post(payment), { code: 'no_rate' });
  post({ type: 'fx.rate', base: 'USD', quote: 'EUR', rate: '0.5' });
  post({ type: 'fx.rate', base: 'USD', quote: 'EUR', rate: '0.9' });
  post(payment);
  assert.deepEqual(balances(ledger), {
    'external:buyers USD': '-100.00',
    'platform:fees EUR': '9.00',
    'platform:fx EUR': '-90.00',
    'platform:fx USD': '100.00',
    'seller:s1:available EUR': '81.00',
  });
});

test('partial refunds unwind a payment exactly, even after the rate moves', (t) => {
  const { ledger, post } = memoryLedger(t);
  post({ type: 'account.open', seller: 's1', currency: 'EUR', feeBps: 333 });
  post({ type: 'fx.rate', base: 'USD', quote: 'EUR', rate: '0.9137' });
  post({ type: 'payment', paymentId: 'p1', seller: 's1', amount: '10.01', currency: 'USD' });
  post({ type: 'fx.rate', base: 'USD', quote: 'EUR', rate: '1.2' });
  for (const amount of ['0.01', '3.33', '3.33', '3.33', '0.01']) {
    const { event } = post({ type: 'refund', paymentId: 'p1', amount, currency: 'USD' });
    const toSeller = event.postings.find((posting) => posting.account === 'seller:s1:available');
    assert.ok(!toSeller || toSeller.amount < 0n, 'a refund never pays the seller');
  }
  for (const [account, amount] of Object.entries(balances(ledger))) assert.equal(amount, '0.00', account);
  assert.throws(() => post({ type: 'refund', paymentId: 'p1', amount: '0.01', currency: 'USD' }), {
    code: 'refund_too_large',
  });
});

test('holds move money out of available and back', (t) => {
  const { ledger, post } = memoryLedger(t);
  post({ type: 'account.open', seller: 's1', currency: 'GBP', feeBps: 0 });
  post({ type: 'payment', paymentId: 'p1', seller: 's1', amount: '50.00', currency: 'GBP' });
  const hold = { type: 'hold.place', holdId: 'h1', seller: 's1', amount: '20.00', currency: 'GBP' };
  assert.throws(() => post({ ...hold, amount: '50.01' }), { code: 'insufficient_funds' });
  assert.throws(() => post({ ...hold, currency: 'USD' }), { code: 'wrong_currency' });

  post(hold);
  assert.equal(balances(ledger)['seller:s1:available GBP'], '30.00');
  assert.equal(balances(ledger)['seller:s1:held GBP'], '20.00');

  post({ type: 'hold.release', holdId: 'h1' });
  assert.equal(balances(ledger)['seller:s1:available GBP'], '50.00');
  assert.equal(balances(ledger)['seller:s1:held GBP'], '0.00');
  assert.throws(() => post({ type: 'hold.release', holdId: 'h1' }), { code: 'hold_released' });
});

test('malformed commands are refused', (t) => {
  const { ledger, post } = memoryLedger(t);
  const open = { type: 'account.open', seller: 's1', currency: 'USD', feeBps: 0 };
  for (const bad of [
    { ...open, type: 'payout' },
    { ...open, seller: 'a:b' },
    { ...open, currency: 'XXX' },
    { ...open, feeBps: 10_001 },
    { ...open, extra: true },
    { ...open, idempotencyKey: '' },
    { type: 'payment', paymentId: 'p1', seller: 's1', amount: 10, currency: 'USD' },
    { type: 'payment', paymentId: 'p1', seller: 's1', amount: '0.00', currency: 'USD' },
    { type: 'fx.rate', base: 'USD', quote: 'USD', rate: '1' },
    { type: 'fx.rate', base: 'USD', quote: 'EUR', rate: '0.00' },
  ]) {
    assert.throws(() => post(bad), { kind: 'invalid' }, JSON.stringify(bad));
  }
  assert.equal(ledger.state.seq, 0);
});
