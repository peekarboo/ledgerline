import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { TestContext } from 'node:test';
import { Ledger } from '../src/ledger.ts';

/** A path for a database that is deleted when the test ends. */
export function tempDb(t: TestContext): string {
  const dir = mkdtempSync(join(tmpdir(), 'ledgerline-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return join(dir, 'test.db');
}

/** An in-memory ledger plus a `post` that fills in a fresh idempotency key. */
export function memoryLedger(t: TestContext) {
  const ledger = new Ledger(':memory:');
  t.after(() => ledger.close());
  let key = 0;
  const post = (command: object) => ledger.submit({ idempotencyKey: `k${++key}`, ...command });
  return { ledger, post };
}
