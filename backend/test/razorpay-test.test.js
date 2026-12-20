import assert from 'node:assert/strict';
import { createHmac } from 'node:crypto';
import { test } from 'node:test';
import { razorpayTestPayouts, verifyRazorpayPayoutNotice } from '../src/razorpay-sandbox.js';

const config = { keyId: 'rzp_test_fake', keySecret: 'fixture', accountNumber: '1234567890' };
const input = { withdrawalId: 'a'.repeat(24), fundAccountId: 'fa_fake', amountPaise: 10000 };
const payout = {
  id: 'pout_fake', status: 'queued', reference_id: input.withdrawalId,
  amount: input.amountPaise, currency: 'INR', fund_account_id: input.fundAccountId,
};

test('verifies the raw payout webhook and uses the provider read API for a matched status', async () => {
  const rawBody = Buffer.from(JSON.stringify({
    event: 'payout.updated', payload: { payout: { entity: { id: payout.id, status: 'failed' } } },
  }));
  const webhookSecret = 'test-webhook-key';
  const signature = createHmac('sha256', webhookSecret).update(rawBody).digest('hex');
  const notice = { rawBody, signature, eventId: 'evt-synthetic', webhookSecret };
  assert.deepEqual(verifyRazorpayPayoutNotice(notice), { eventId: notice.eventId, providerId: payout.id });
  assert.throws(() => verifyRazorpayPayoutNotice({ ...notice, rawBody: Buffer.concat([rawBody, Buffer.from(' ')]) }), /signature/);
  const adapter = razorpayTestPayouts({ ...config, fetchImpl: async (url, options) => {
    assert.equal(url, 'https://api.razorpay.com/v1/payouts/pout_fake');
    assert.equal(options.method, undefined);
    return Response.json({ ...payout, status: 'processed' });
  } });
  const request = { ...input, providerId: payout.id };
  assert.deepEqual(await adapter.fetchStatus(request), { providerId: payout.id, status: 'processed' });
  await assert.rejects(adapter.fetchStatus({ ...request, amountPaise: 99 }), /did not match/);
});

test('builds a test-only UPI request with a stable provider idempotency key', async () => {
  const requests = [];
  const adapter = razorpayTestPayouts({ ...config, fetchImpl: async (url, request) => {
    requests.push({ url, headers: request.headers, body: JSON.parse(request.body) });
    return Response.json(payout);
  } });
  const result = await adapter.submit(input);
  await adapter.submit(input);

  assert.deepEqual(requests[0], requests[1]);
  assert.equal(requests[0].url, 'https://api.razorpay.com/v1/payouts');
  assert.equal(requests[0].headers['X-Payout-Idempotency'], input.withdrawalId);
  assert.equal(requests[0].body.currency, 'INR');
  assert.equal(requests[0].body.mode, 'UPI');
  assert.equal(requests[0].body.amount, input.amountPaise);
  assert.deepEqual(result, { providerId: 'pout_fake', status: 'queued' });
});

test('rejects live keys, bad payouts and ambiguous or mismatched provider responses', async () => {
  assert.throws(() => razorpayTestPayouts({ ...config, keyId: 'rzp_live_fake' }), /test credentials/);
  const adapter = razorpayTestPayouts({ ...config, fetchImpl: async () => Response.json({ ...payout, amount: 5 }) });
  await assert.rejects(adapter.submit({ ...input, amountPaise: 0.1 }), /whole paise/);
  await assert.rejects(adapter.submit(input), /did not match/);
  const timeout = razorpayTestPayouts({ ...config, fetchImpl: async () => { throw new Error('network error'); } });
  await assert.rejects(timeout.submit(input), /Reconcile before/);
});
