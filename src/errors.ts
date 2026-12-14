/**
 * invalid:  the request is malformed and can never succeed.
 * conflict: the idempotency key was already used for something else.
 * rejected: well-formed, but the ledger's current state doesn't allow it.
 */
export type ErrorKind = 'invalid' | 'conflict' | 'rejected';

export class LedgerError extends Error {
  readonly kind: ErrorKind;
  readonly code: string;

  constructor(kind: ErrorKind, code: string, message: string) {
    super(message);
    this.name = 'LedgerError';
    this.kind = kind;
    this.code = code;
  }
}
