import { parseSubmission } from './command.ts';
import { apply, decide, emptyState } from './engine.ts';
import type { LedgerEvent, State } from './engine.ts';
import { LedgerError } from './errors.ts';
import { encodePostings, EventLog } from './log.ts';

export interface SubmitResult {
  event: LedgerEvent;
  /** True if this key was applied before. `event` is then the original one. */
  duplicate: boolean;
}

/** Ties the pure engine to the stored log. Opening a ledger replays it from event 1. */
export class Ledger {
  readonly #log: EventLog;
  readonly #state: State = emptyState();

  constructor(path: string, options?: { durable?: boolean }) {
    this.#log = new EventLog(path, options);
    this.#catchUp();
  }

  /** The current state, including events other processes have appended. Treat as read-only. */
  get state(): State {
    this.#catchUp();
    return this.#state;
  }

  submit(input: unknown, at: string = new Date().toISOString()): SubmitResult {
    const { idempotencyKey, command } = parseSubmission(input);
    const result = this.#log.transaction((): SubmitResult => {
      const existing = this.#log.findByKey(idempotencyKey);
      if (existing) {
        // Commands are canonical, so equal commands have equal JSON.
        if (JSON.stringify(existing.command) !== JSON.stringify(command)) {
          throw new LedgerError(
            'conflict',
            'key_reused',
            `idempotency key "${idempotencyKey}" was already used for a different command (event ${existing.seq})`,
          );
        }
        return { event: existing, duplicate: true };
      }
      this.#catchUp();
      const postings = decide(this.#state, command);
      const event = { seq: this.#state.seq + 1, idempotencyKey, at, command, postings };
      this.#log.append(event);
      return { event, duplicate: false };
    });
    // Only after the commit, so memory never runs ahead of the log.
    if (!result.duplicate) apply(this.#state, result.event);
    return result;
  }

  /**
   * Rebuilds state from event 1, and checks that today's code would still make
   * every decision the log recorded. Throws at the first event that differs.
   */
  replay(): State {
    const state = emptyState();
    for (const event of this.#log.readAfter(0)) {
      const expected = encodePostings(decide(state, event.command));
      const recorded = encodePostings(event.postings);
      if (expected !== recorded) {
        throw new Error(`event ${event.seq} was recorded as ${recorded}, but this code produces ${expected}`);
      }
      apply(state, event);
    }
    return state;
  }

  close(): void {
    this.#log.close();
  }

  #catchUp(): void {
    for (const event of this.#log.readAfter(this.#state.seq)) apply(this.#state, event);
  }
}
