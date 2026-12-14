import { existsSync } from 'node:fs';
import { text } from 'node:stream/consumers';
import { parseArgs } from 'node:util';
import { digest, listBalances } from './engine.ts';
import { LedgerError } from './errors.ts';
import { createApi, presentEvent } from './http.ts';
import { Ledger } from './ledger.ts';
import { seedWeek } from './seed.ts';

const USAGE = `Usage: node src/cli.ts <command> [--db <file>]

  post <json>          post one event ("-" reads it from stdin)
  balances [account]   print balances, e.g. "balances seller:s0001"
  replay               rebuild from event 1, check every event, print the digest
  serve                start the HTTP API on 127.0.0.1 [--port 4100]
  seed                 fill an empty ledger with a simulated week
                       [--sellers 1000] [--events 50000] [--seed 1]

  --db defaults to ledgerline.db in the current directory.`;

async function main(): Promise<void> {
  const { values, positionals } = parseArgs({
    allowPositionals: true,
    options: {
      db: { type: 'string', default: 'ledgerline.db' },
      port: { type: 'string', default: '4100' },
      sellers: { type: 'string', default: '1000' },
      events: { type: 'string', default: '50000' },
      seed: { type: 'string', default: '1' },
      help: { type: 'boolean', short: 'h', default: false },
    },
  });
  const [command, argument] = positionals;
  if (values.help || !command) {
    console.log(USAGE);
    return;
  }

  switch (command) {
    case 'post': {
      if (argument === undefined) throw new Error('post needs a JSON argument, or "-" for stdin');
      const input = parseJson(argument === '-' ? await text(process.stdin) : argument);
      return withLedger(new Ledger(values.db), (ledger) => {
        const { event, duplicate } = ledger.submit(input);
        console.log(JSON.stringify({ duplicate, event: presentEvent(event) }, null, 2));
      });
    }
    case 'balances':
      return withLedger(openExisting(values.db), (ledger) => {
        const rows = listBalances(ledger.state, argument);
        const accountWidth = Math.max(0, ...rows.map((row) => row.account.length));
        const amountWidth = Math.max(0, ...rows.map((row) => row.amount.length));
        for (const { account, currency, amount } of rows) {
          console.log(`${account.padEnd(accountWidth)}  ${amount.padStart(amountWidth)} ${currency}`);
        }
      });
    case 'replay':
      return withLedger(openExisting(values.db), (ledger) => {
        const state = ledger.replay();
        console.log(`${state.seq} events replayed, every one matches\nbalances sha256 ${digest(state)}`);
      });
    case 'seed':
      return withLedger(new Ledger(values.db, { durable: false }), (ledger) => {
        const summary = seedWeek(ledger, {
          sellers: wholeNumber('sellers', values.sellers),
          events: wholeNumber('events', values.events),
          seed: wholeNumber('seed', values.seed),
        });
        console.log(`${summary.events} events written to ${values.db} (plus ${summary.retries} retries, ignored)`);
        for (const [type, count] of Object.entries(summary.byType)) console.log(`  ${type.padEnd(13)} ${count}`);
        console.log(`balances sha256 ${digest(ledger.state)}`);
      });
    case 'serve': {
      const port = wholeNumber('port', values.port);
      const ledger = new Ledger(values.db);
      const server = createApi(ledger);
      server.on('error', fail);
      server.listen(port, '127.0.0.1', () => {
        console.log(`Ledgerline is serving ${values.db} (${ledger.state.seq} events) on http://127.0.0.1:${port}`);
      });
      for (const signal of ['SIGINT', 'SIGTERM'] as const) {
        process.once(signal, () => {
          server.close(() => ledger.close());
          server.closeIdleConnections();
        });
      }
      return;
    }
    default:
      throw new Error(`unknown command "${command}"\n\n${USAGE}`);
  }
}

function withLedger(ledger: Ledger, work: (ledger: Ledger) => void): void {
  try {
    work(ledger);
  } finally {
    ledger.close();
  }
}

/** Opening creates the file, so a mistyped path would look like an empty ledger. */
function openExisting(path: string): Ledger {
  if (!existsSync(path)) throw new Error(`no ledger at ${path}`);
  return new Ledger(path);
}

function parseJson(input: string): unknown {
  try {
    return JSON.parse(input);
  } catch {
    throw new Error('that is not valid JSON');
  }
}

function wholeNumber(name: string, value: string): number {
  if (!/^\d{1,9}$/.test(value)) throw new Error(`--${name} must be a whole number`);
  return Number(value);
}

function fail(error: unknown): void {
  const prefix = error instanceof LedgerError ? `${error.code}: ` : '';
  console.error(prefix + (error instanceof Error ? error.message : String(error)));
  process.exitCode = 1;
}

main().catch(fail);
