import assert from 'node:assert/strict';
import { test } from 'node:test';
import { serializeBalances } from '../src/engine.ts';
import { Ledger } from '../src/ledger.ts';
import { memoryLedger, tempDb } from './helpers.ts';

const OPEN = { type: 'account.open', seller: 's1', currency: 'USD', feeBps: 500 };
const PAY = { idempotencyKey: 'pay-1', type: 'payment', paymentId: 'p1', seller: 's1', amount: '10.00', currency: 'USD' };

test('a duplicate key changes nothing and returns the original event', (t) => {
  const { ledger, post } = memoryLedger(t);
  post(OPEN);
  const first = ledger.submit(PAY);
  const before = serializeBalances(ledger.state);

  const second = ledger.submit(PAY);
  assert.equal(first.duplicate, false);
  assert.equal(second.duplicate, true);
  assert.deepEqual(second.event, first.event);
  assert.equal(ledger.state.seq, 2);
  assert.equal(serializeBalances(ledger.state), before);
});

test('the same request written differently is still a duplicate', (t) => {
  const { ledger, post } = memoryLedger(t);
  post(OPEN);
  ledger.submit(PAY);
  const reordered = Object.fromEntries(Object.entries({ ...PAY, amount: '10' }).reverse());
  assert.equal(ledger.submit(reordered).duplicate, true);
});

test('reusing a key for a different command is a conflict', (t) => {
  const { ledger, post } = memoryLedger(t);
  post(OPEN);
  ledger.submit(PAY);
  const before = serializeBalances(ledger.state);
  assert.throws(() => ledger.submit({ ...PAY, amount: '11.00' }), { kind: 'conflict', code: 'key_reused' });
  assert.equal(ledger.state.seq, 2);
  assert.equal(serializeBalances(ledger.state), before);
});

test('a rejected command does not use up its key', (t) => {
  const { ledger, post } = memoryLedger(t);
  assert.throws(() => ledger.submit(PAY), { kind: 'rejected', code: 'seller_not_found' });
  post(OPEN);
  assert.equal(ledger.submit(PAY).duplicate, false);
});

test('keys hold across restarts and between two open ledgers', (t) => {
  const path = tempDb(t);
  const a = new Ledger(path);
  const b = new Ledger(path);
  a.submit({ idempotencyKey: 'open', ...OPEN });
  assert.equal(b.submit(PAY).duplicate, false);
  assert.equal(a.submit(PAY).duplicate, true);
  assert.equal(serializeBalances(a.state), serializeBalances(b.state));
  a.close();
  b.close();

  const c = new Ledger(path);
  t.after(() => c.close());
  assert.equal(c.submit(PAY).duplicate, true);
  assert.equal(c.state.seq, 2);
});
