import { createServer } from 'node:http';
import type { IncomingMessage, Server } from 'node:http';
import { digest, listBalances } from './engine.ts';
import type { LedgerEvent } from './engine.ts';
import { LedgerError } from './errors.ts';
import type { ErrorKind } from './errors.ts';
import type { Ledger } from './ledger.ts';
import { formatAmount } from './money.ts';

const STATUS: Record<ErrorKind, number> = { invalid: 400, conflict: 409, rejected: 422 };
const MAX_BODY_BYTES = 64 * 1024;

interface Reply {
  status: number;
  body: unknown;
}

export function createApi(ledger: Ledger): Server {
  return createServer(async (request, response) => {
    const { status, body } = await route(ledger, request).catch(toErrorReply);
    response.writeHead(status, { 'content-type': 'application/json' });
    response.end(`${JSON.stringify(body)}\n`);
  });
}

async function route(ledger: Ledger, request: IncomingMessage): Promise<Reply> {
  const url = new URL(request.url ?? '/', 'http://localhost');
  switch (`${request.method} ${url.pathname}`) {
    case 'POST /events': {
      const { event, duplicate } = ledger.submit(await readJson(request));
      return { status: duplicate ? 200 : 201, body: { duplicate, event: presentEvent(event) } };
    }
    case 'GET /balances': {
      const { state } = ledger;
      const account = url.searchParams.get('account') ?? undefined;
      return { status: 200, body: { seq: state.seq, digest: digest(state), balances: listBalances(state, account) } };
    }
    default:
      return errorReply(404, 'not_found', `no route for ${request.method} ${url.pathname}`);
  }
}

/** An event as plain JSON, with amounts as decimal strings. */
export function presentEvent(event: LedgerEvent): object {
  return {
    ...event,
    postings: event.postings.map((posting) => ({
      ...posting,
      amount: formatAmount(posting.amount, posting.currency),
    })),
  };
}

async function readJson(request: IncomingMessage): Promise<unknown> {
  // Also keeps web pages out: a cross-site JSON post needs a CORS preflight,
  // which this server never grants.
  if (request.headers['content-type']?.split(';')[0]?.trim().toLowerCase() !== 'application/json') {
    throw new LedgerError('invalid', 'bad_request', 'content-type must be application/json');
  }
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of request as AsyncIterable<Buffer>) {
    size += chunk.length;
    if (size > MAX_BODY_BYTES) throw new LedgerError('invalid', 'bad_request', 'request body is too large');
    chunks.push(chunk);
  }
  try {
    return JSON.parse(Buffer.concat(chunks).toString('utf8'));
  } catch {
    throw new LedgerError('invalid', 'bad_request', 'request body is not valid JSON');
  }
}

function toErrorReply(error: unknown): Reply {
  if (error instanceof LedgerError) return errorReply(STATUS[error.kind], error.code, error.message);
  console.error(error);
  return errorReply(500, 'internal', 'something went wrong; see the server log');
}

function errorReply(status: number, code: string, message: string): Reply {
  return { status, body: { error: { code, message } } };
}
