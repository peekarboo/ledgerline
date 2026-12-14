import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import { digest, serializeBalances, trialBalance } from '../src/engine.ts';
import { Ledger } from '../src/ledger.ts';
import { EventLog } from '../src/log.ts';
import { seedWeek } from '../src/seed.ts';
import { tempDb } from './helpers.ts';

const SMALL_WEEK = { sellers: 40, events: 3_000 };

function assertSumsToZero(sums: Map<string, bigint>, context: string): void {
  for (const [currency, sum] of sums) assert.equal(sum, 0n, `${currency} ${context}`);
}

test('every event and every total sums to zero per currency', (t) => {
  for (const seed of [1, 2, 3]) {
    const path = tempDb(t);
    const ledger = new Ledger(path, { durable: false });
    seedWeek(ledger, { ...SMALL_WEEK, seed });

    const totals = trialBalance(ledger.state);
    assert.deepEqual([...totals.keys()].sort(), ['EUR', 'GBP', 'JPY', 'USD']);
    assertSumsToZero(totals, `total, seed ${seed}`);
    ledger.close();

    // Summed here from the stored log, without going through the engine's own check.
    const log = new EventLog(path);
    let events = 0;
    for (const event of log.readAfter(0)) {
      const sums = new Map<string, bigint>();
      for (const { currency, amount } of event.postings) sums.set(currency, (sums.get(currency) ?? 0n) + amount);
      assertSumsToZero(sums, `in event ${event.seq}, seed ${seed}`);
      events++;
    }
    log.close();
    assert.equal(events, SMALL_WEEK.events);
  }
});

test('replaying twice is byte-identical, and matches the live balances', (t) => {
  const path = tempDb(t);
  const live = new Ledger(path, { durable: false });
  seedWeek(live, SMALL_WEEK);
  const expected = serializeBalances(live.state);
  live.close();
  assert.ok(expected.length > 0);

  const reopened = new Ledger(path);
  t.after(() => reopened.close());
  assert.equal(serializeBalances(reopened.replay()), expected);
  assert.equal(serializeBalances(reopened.replay()), expected);
  assert.equal(serializeBalances(reopened.state), expected);
});

test('the seed is reproducible, and different seeds differ', () => {
  const run = (seed: number): string => {
    const ledger = new Ledger(':memory:');
    seedWeek(ledger, { ...SMALL_WEEK, seed });
    const result = digest(ledger.state);
    ledger.close();
    return result;
  };
  assert.equal(run(7), run(7));
  assert.notEqual(run(7), run(8));
});

test('the log refuses updates, deletes and overwrites', (t) => {
  const path = tempDb(t);
  const ledger = new Ledger(path);
  ledger.submit({ idempotencyKey: 'a', type: 'account.open', seller: 's1', currency: 'USD', feeBps: 0 });
  ledger.close();

  const db = new DatabaseSync(path);
  t.after(() => db.close());
  for (const sql of [
    "UPDATE events SET postings = '[]'",
    'DELETE FROM events',
    "INSERT OR REPLACE INTO events VALUES (1, 'b', '', '{}', '[]')",
    "INSERT OR REPLACE INTO events VALUES (2, 'a', '', '{}', '[]')",
    "INSERT INTO events VALUES (5, 'b', '', '{}', '[]')",
  ]) {
    assert.throws(() => db.exec(sql), /append-only/, sql);
  }
});

test('replay reports an event the current code would not produce', (t) => {
  const path = tempDb(t);
  const log = new EventLog(path);
  log.append({
    seq: 1,
    idempotencyKey: 'a',
    at: '2026-01-05T00:00:00.000Z',
    command: { type: 'account.open', seller: 's1', currency: 'USD', feeBps: 0 },
    postings: [
      { account: 'external:buyers', currency: 'USD', amount: -5n },
      { account: 'seller:s1:available', currency: 'USD', amount: 5n },
    ],
  });
  log.close();
  const ledger = new Ledger(path);
  t.after(() => ledger.close());
  assert.throws(() => ledger.replay(), /event 1 was recorded as/);
});
