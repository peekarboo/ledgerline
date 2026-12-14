import assert from 'node:assert/strict';
import { once } from 'node:events';
import type { AddressInfo } from 'node:net';
import { test } from 'node:test';
import { createApi } from '../src/http.ts';
import { memoryLedger } from './helpers.ts';

test('the HTTP API posts events and reads balances', async (t) => {
  const { ledger } = memoryLedger(t);
  const server = createApi(ledger).listen(0, '127.0.0.1');
  t.after(() => server.close());
  await once(server, 'listening');
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;

  const post = async (body: unknown, type = 'application/json') => {
    const response = await fetch(`${base}/events`, {
      method: 'POST',
      headers: { 'content-type': type },
      body: typeof body === 'string' ? body : JSON.stringify(body),
    });
    return { status: response.status, body: (await response.json()) as any };
  };

  const pay = { idempotencyKey: 'b', type: 'payment', paymentId: 'p1', seller: 's1', amount: '8.00', currency: 'USD' };
  assert.equal((await post(pay)).status, 422);
  assert.equal(
    (await post({ idempotencyKey: 'a', type: 'account.open', seller: 's1', currency: 'USD', feeBps: 1000 })).status,
    201,
  );
  const created = await post(pay);
  assert.equal(created.status, 201);
  assert.equal(created.body.event.seq, 2);
  const repeated = await post(pay);
  assert.equal(repeated.status, 200);
  assert.deepEqual(repeated.body, { duplicate: true, event: created.body.event });
  assert.equal((await post({ ...pay, amount: '9.00' })).status, 409);
  assert.equal((await post('{nope')).status, 400);
  assert.equal((await post(pay, 'text/plain')).status, 400);

  const response = await fetch(`${base}/balances?account=seller:s1`);
  const { seq, digest, balances } = (await response.json()) as any;
  assert.equal(seq, 2);
  assert.match(digest, /^[0-9a-f]{64}$/);
  assert.deepEqual(balances, [{ account: 'seller:s1:available', currency: 'USD', amount: '7.20' }]);

  assert.equal((await fetch(`${base}/nope`)).status, 404);
});
