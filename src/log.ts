import { DatabaseSync } from 'node:sqlite';
import type { StatementSync } from 'node:sqlite';
import type { LedgerEvent, Posting } from './engine.ts';

// The only file that knows about SQLite, and it only stores and fetches
// events. Balances are never computed in SQL or written to disk.

const SCHEMA = `
  CREATE TABLE IF NOT EXISTS events (
    seq             INTEGER PRIMARY KEY,
    idempotency_key TEXT NOT NULL UNIQUE,
    at              TEXT NOT NULL,
    command         TEXT NOT NULL,
    postings        TEXT NOT NULL
  ) STRICT;

  CREATE TRIGGER IF NOT EXISTS events_no_update BEFORE UPDATE ON events
  BEGIN SELECT RAISE(ABORT, 'the event log is append-only'); END;

  CREATE TRIGGER IF NOT EXISTS events_no_delete BEFORE DELETE ON events
  BEGIN SELECT RAISE(ABORT, 'the event log is append-only'); END;

  -- Keeps seq gapless, and stops INSERT OR REPLACE from overwriting history
  -- (its implicit delete doesn't fire the trigger above by default).
  CREATE TRIGGER IF NOT EXISTS events_only_append BEFORE INSERT ON events
  WHEN NEW.seq <> (SELECT COALESCE(MAX(seq), 0) + 1 FROM events)
    OR EXISTS (SELECT 1 FROM events WHERE idempotency_key = NEW.idempotency_key)
  BEGIN SELECT RAISE(ABORT, 'the event log is append-only'); END;
`;

interface Row {
  seq: number;
  idempotency_key: string;
  at: string;
  command: string;
  postings: string;
}

export class EventLog {
  readonly #db: DatabaseSync;
  readonly #insert: StatementSync;
  readonly #byKey: StatementSync;
  readonly #after: StatementSync;

  /** `durable: false` skips fsync. Only for data you can regenerate. */
  constructor(path: string, { durable = true } = {}) {
    this.#db = new DatabaseSync(path);
    this.#db.exec('PRAGMA busy_timeout = 5000');
    this.#db.exec('PRAGMA journal_mode = WAL');
    this.#db.exec(`PRAGMA synchronous = ${durable ? 'FULL' : 'OFF'}`);
    this.#db.exec(SCHEMA);
    this.#insert = this.#db.prepare(
      'INSERT INTO events (seq, idempotency_key, at, command, postings) VALUES (?, ?, ?, ?, ?)',
    );
    this.#byKey = this.#db.prepare('SELECT * FROM events WHERE idempotency_key = ?');
    this.#after = this.#db.prepare('SELECT * FROM events WHERE seq > ? ORDER BY seq');
  }

  append(event: LedgerEvent): void {
    this.#insert.run(
      event.seq,
      event.idempotencyKey,
      event.at,
      JSON.stringify(event.command),
      encodePostings(event.postings),
    );
  }

  findByKey(idempotencyKey: string): LedgerEvent | undefined {
    const row = this.#byKey.get(idempotencyKey);
    return row && decode(row as unknown as Row);
  }

  *readAfter(seq: number): Generator<LedgerEvent> {
    for (const row of this.#after.iterate(seq)) yield decode(row as unknown as Row);
  }

  /** Takes the write lock up front, so nobody else can append while `work` runs. */
  transaction<T>(work: () => T): T {
    this.#db.exec('BEGIN IMMEDIATE');
    try {
      const result = work();
      this.#db.exec('COMMIT');
      return result;
    } catch (error) {
      if (this.#db.isTransaction) this.#db.exec('ROLLBACK');
      throw error;
    }
  }

  close(): void {
    this.#db.close();
  }
}

/** Postings as JSON, with amounts as strings of minor units since JSON has no bigint. */
export function encodePostings(postings: Posting[]): string {
  return JSON.stringify(postings.map(({ account, currency, amount }) => [account, currency, amount.toString()]));
}

function decode(row: Row): LedgerEvent {
  const postings = JSON.parse(row.postings) as [string, Posting['currency'], string][];
  return {
    seq: row.seq,
    idempotencyKey: row.idempotency_key,
    at: row.at,
    command: JSON.parse(row.command) as LedgerEvent['command'],
    postings: postings.map(([account, currency, amount]) => ({ account, currency, amount: BigInt(amount) })),
  };
}
