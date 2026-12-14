# Ledgerline

A deterministic replay engine for a marketplace payments ledger.

Every change is an event in an append-only log. Balances are never stored: they
are worked out by replaying the log, and the same events always give
byte-identical balances. Bookkeeping is double-entry, so every event's postings
sum to zero in each currency.

Status: an early core, run locally against fake data. It has never handled real money.

## Run it

You need Node 22.18 or newer. There are no runtime dependencies and no build
step: Node runs the TypeScript directly, and SQLite is built in.

```sh
npm run seed                  # a simulated week: 1,000 sellers, 50,000 events
npm run ledgerline -- replay  # rebuild from event 1, check every event, print the digest
npm run ledgerline -- balances platform
npm run ledgerline -- balances seller:s0001
npm start                     # HTTP API on http://127.0.0.1:4100
npm test
```

Data goes in `ledgerline.db` in the current directory; pass `--db <file>` to
change that. `seed` only writes to an empty ledger, and the same `--seed` always
produces the same events. `npm run ledgerline -- --help` lists everything.

**On an offline machine**, copying the repo is enough for all of the above. Only
`npm run typecheck` needs `node_modules` (TypeScript and the Node types), so run
`npm ci` before you disconnect if you want it. TypeScript 7 installs a
platform-specific binary, so do that on the same OS and architecture.

## Post events

The CLI and the HTTP API take the same JSON:

```sh
npm run ledgerline -- post '{"idempotencyKey":"k1","type":"account.open","seller":"ana","currency":"EUR","feeBps":290}'

curl localhost:4100/events -H 'content-type: application/json' \
  -d '{"idempotencyKey":"k2","type":"payment","paymentId":"p1","seller":"ana","amount":"40.00","currency":"EUR"}'

curl 'localhost:4100/balances?account=seller:ana'
```

| `type` | Other fields | Effect |
| --- | --- | --- |
| `account.open` | `seller`, `currency`, `feeBps` | Opens a seller, with the currency they settle in and the platform's fee (290 = 2.9%) |
| `fx.rate` | `base`, `quote`, `rate` | Sets how much `quote` one `base` buys, from this event on |
| `payment` | `paymentId`, `seller`, `amount`, `currency` | A buyer pays; converted if the currency isn't the seller's |
| `refund` | `paymentId`, `amount`, `currency` | Refunds all or part of a payment, in the currency the buyer paid |
| `hold.place` | `holdId`, `seller`, `amount`, `currency` | Moves available funds to held |
| `hold.release` | `holdId` | Moves the whole hold back |

Amounts and rates are decimal strings, never JSON numbers. Currencies are USD,
EUR, GBP and JPY; add more in `src/money.ts`.

| HTTP status | Meaning |
| --- | --- |
| 201 | Recorded |
| 200 | This key was already applied; returns the original event |
| 400 | Malformed |
| 409 | This key was already used for a *different* command |
| 422 | The ledger's state doesn't allow it, e.g. not enough funds to hold |

Rejected commands are not recorded and don't use up their key. The API has no
authentication, so it only listens on 127.0.0.1.

## How it works

| File | Job |
| --- | --- |
| `src/engine.ts` | The pure core: `decide` turns a command into postings, `apply` folds an event into state |
| `src/command.ts` | Validates untrusted JSON into a canonical command |
| `src/money.ts` | Integer money, parsing, FX conversion, rounding |
| `src/log.ts` | The only SQLite code: one `events` table, protected by triggers |
| `src/ledger.ts` | Joins the engine to the log: idempotency, catching up, replay |
| `src/cli.ts`, `src/http.ts`, `src/seed.ts` | The ways in |

**Determinism.** The engine uses no clock, randomness, floats or locale-aware
sorting. An event's timestamp is recorded, but no balance depends on it.

**Accounts.** A positive amount adds to an account. `external:buyers` is the
outside world and goes negative as money comes in. Sellers have
`seller:<id>:available` and `seller:<id>:held`. `platform:fees` is revenue, and
`platform:fx` is the platform's open currency position: a conversion goes
through it so that each currency balances by itself.

**Replay.** Events store their postings, so opening a ledger applies what was
recorded and never recalculates it. The `replay` command is stricter: it also
re-runs every decision and stops at the first event today's code would record
differently.

## Choices to confirm

These were judgement calls, and each is easy to change now:

- A refund uses the payment's original FX rate, and returns the fee pro rata.
- A refund can take a seller's available balance below zero, for example while funds are on hold.
- Fees and conversions round half up to the smallest unit.
- A rate works in one direction only: USD→EUR is never inverted to get EUR→USD.

## What's next

Not built yet:

- snapshots, so opening a ledger doesn't replay everything
- crash recovery tests
- out-of-order webhooks
- payouts and disputes
- a generator for faulty bank files
- money bisect: find the event where balances went wrong
- a dashboard
