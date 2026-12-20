import assert from 'node:assert/strict';
import { createDecipheriv, randomBytes, randomUUID } from 'node:crypto';
import { after, before, test } from 'node:test';
import mongoose from 'mongoose';
import { MongoMemoryReplSet } from 'mongodb-memory-server';
import request from 'supertest';
import { createApp } from '../src/app.js';
import { reconcileWallet } from '../src/ledger-reconciliation.js';
import { connectDatabase, Ledger, PayoutOption, Wallet, Withdrawal, WithdrawalEvent } from '../src/models.js';
import { seedPayoutOptions } from '../src/payout.js';
import { creditPlatformReward } from '../src/adjustment.js';
import { enrollPlatformWallet } from '../src/platform-identity.js';
import { razorpayTestPayouts } from '../src/razorpay-sandbox.js';
import { stagingPayouts } from '../src/staging-payout.js';

const payoutKey = randomBytes(32);
const reviewerToken = randomBytes(32).toString('hex');
const api = request(createApp({ jwtSecret: randomBytes(32).toString('hex'), payoutKey, reviewerToken, demoEnabled: true }));
const details = { optionId: 'upi_100', upiId: 'review@sample', quotedCost: 19500 };
let mongo;

async function stagingFixture({ loseDispatchResponse = false } = {}) {
  const { id: walletId } = await enrollPlatformWallet(randomUUID());
  await creditPlatformReward({ walletId, eventId: randomUUID(), amount: 500, currency: 'ves' }, 'staging-rewards');
  const fundAccountId = 'fa_synthetic';
  const amountPaise = 1000;
  let beneficiary = 'staging@sample';
  let providerStatus = 'processing';
  let providerRecord;
  let posts = 0;
  const adapter = razorpayTestPayouts({
    keyId: 'rzp_test_fixture', keySecret: 'fixture', accountNumber: '12345678',
    fetchImpl: async (url, request) => {
      if (url.endsWith('/fund_accounts/' + fundAccountId)) {
        return Response.json({ id: fundAccountId, account_type: 'vpa', active: true, vpa: { address: beneficiary } });
      }
      if (request.method === 'POST') {
        posts++;
        const body = JSON.parse(request.body);
        assert.equal(request.headers['X-Payout-Idempotency'], body.reference_id);
        providerRecord = { id: 'pout_' + body.reference_id, ...body };
        if (loseDispatchResponse) throw new Error('Response lost after acceptance');
      }
      return Response.json({ ...providerRecord, status: providerStatus });
    },
  });
  const service = stagingPayouts({
    adapter, accountScope: 'a'.repeat(64), walletId, fundAccountId, amountPaise, cost: 40, currency: 'ves',
    operator: 'staging-reviewer', keys: { current: payoutKey, version: 'sandbox-v1', previous: {} },
  });
  return { service, walletId, setStatus: status => { providerStatus = status; },
    dispatchCount: () => posts, providerId: () => providerRecord.id, setBeneficiary: value => { beneficiary = value; } };
}

test('dispatches a staging payout once and settles only from a matched provider read', async () => {
  const fixture = await stagingFixture();
  const { service, walletId } = fixture;
  const key = randomUUID();
  const { withdrawal } = await service.queue(key, 'staging@sample');
  assert.equal((await service.queue(key, 'staging@sample')).withdrawal.id, withdrawal.id);
  await Promise.all([service.dispatch(withdrawal.id), service.dispatch(withdrawal.id)]);
  assert.equal(fixture.dispatchCount(), 1);
  assert.equal((await service.reconcile(withdrawal.id)).state, 'PROCESSING');
  fixture.setStatus('processed');
  const outcomes = await Promise.all([service.reconcile(withdrawal.id), service.reconcile(withdrawal.id)]);
  assert.ok(outcomes.every(outcome => outcome.state === 'APPROVED'));
  assert.equal((await Wallet.findById(walletId)).balances.ves, 460);
  assert.equal(await WithdrawalEvent.countDocuments({ withdrawalId: withdrawal.id, to: 'APPROVED' }), 1);
  assert.equal((await reconcileWallet(walletId)).consistent, true);
  await assert.rejects(creditPlatformReward({
    walletId, eventId: randomUUID(), amount: Number.MAX_SAFE_INTEGER - 460, currency: 'ves',
  }, 'staging-rewards'), { code: 'BALANCE_LIMIT' });
  fixture.setStatus('reversed');
  const reversals = await Promise.all([service.reconcile(withdrawal.id), service.reconcile(withdrawal.id)]);
  assert.ok(reversals.every(outcome => outcome.state === 'REJECTED'));
  assert.equal((await Wallet.findById(walletId)).balances.ves, 500);
  assert.equal(await WithdrawalEvent.countDocuments({ withdrawalId: withdrawal.id, from: 'APPROVED', to: 'REJECTED' }), 1);
  assert.equal(await Ledger.countDocuments({ withdrawalId: withdrawal.id, source: 'WITHDRAWAL_REVERSAL' }), 1);
  assert.equal((await reconcileWallet(walletId)).consistent, true);
});

test('rejects mismatched beneficiaries at queue and stops dispatch if the provider beneficiary changes', async () => {
  const fixture = await stagingFixture();
  const { service, walletId } = fixture;
  const key = randomUUID();
  await assert.rejects(service.queue(key, 'other@sample'), /did not match/);
  assert.equal((await Wallet.findById(walletId)).balances.ves, 500);
  assert.equal(await Withdrawal.countDocuments({ userId: walletId }), 0);
  const { withdrawal } = await service.queue(key, 'staging@sample');
  fixture.setBeneficiary('other@sample');
  await assert.rejects(service.dispatch(withdrawal.id), /did not match/);
  assert.equal(fixture.dispatchCount(), 0);
  assert.equal((await Withdrawal.findById(withdrawal.id).select('+sandbox')).sandbox.dispatch, 'READY');
  assert.equal((await reconcileWallet(walletId)).consistent, true);
});

test('recovers uncertain dispatch by matching the original provider ID and credits a confirmed reversal once', async () => {
  const fixture = await stagingFixture({ loseDispatchResponse: true });
  const { service, walletId } = fixture;
  const { withdrawal } = await service.queue(randomUUID(), 'staging@sample');
  assert.equal((await service.dispatch(withdrawal.id)).dispatch, 'UNCERTAIN');
  await service.dispatch(withdrawal.id);
  assert.equal(fixture.dispatchCount(), 1);
  await assert.rejects(service.reconcile(withdrawal.id), { code: 'PAYOUT_ID_REQUIRED' });
  fixture.setStatus('failed');
  await assert.rejects(service.reconcile(withdrawal.id, 'pout_different'), /did not match/);
  assert.equal((await service.reconcile(withdrawal.id, fixture.providerId())).state, 'PROCESSING');
  assert.equal((await Wallet.findById(walletId)).balances.ves, 460);
  fixture.setStatus('reversed');
  const results = await Promise.all([service.reconcile(withdrawal.id), service.reconcile(withdrawal.id)]);
  assert.ok(results.every(result => result.state === 'REJECTED'));
  assert.equal((await Wallet.findById(walletId)).balances.ves, 500);
  assert.equal(await Ledger.countDocuments({ withdrawalId: withdrawal.id, source: 'WITHDRAWAL_REVERSAL' }), 1);
  assert.equal((await reconcileWallet(walletId)).consistent, true);
});

before(async () => {
  mongo = await MongoMemoryReplSet.create({
    binary: { version: '8.0.12' }, replSet: { count: 1, storageEngine: 'wiredTiger' },
  });
  await connectDatabase(mongo.getUri('payout_tests'));
  await seedPayoutOptions();
});

after(async () => {
  await mongoose.disconnect();
  await mongo?.stop();
});

async function demo() {
  return (await api.post('/api/auth/demo').set('Idempotency-Key', randomUUID()).expect(201)).body;
}

async function reviewerSession(instance = api, code = reviewerToken) {
  return (await instance.post('/api/admin/session').auth(code, { type: 'bearer' }).expect(200)).body.token;
}

function submit(session, body = details, key = randomUUID()) {
  return api.post('/api/withdrawals').auth(session.token, { type: 'bearer' })
    .set('Idempotency-Key', key).send(body);
}

async function balance(session) {
  return (await Wallet.findById(session.user.id).lean()).balances.ves;
}

test('uses the database catalog for available options and preserves configured values on reseed', async () => {
  const session = await demo();
  await api.get('/api/payout/options').expect(401);
  await PayoutOption.updateOne({ _id: 'upi_10' }, { cost: 2500, active: false });
  try {
    await seedPayoutOptions();
    const { body } = await api.get('/api/payout/options').auth(session.token, { type: 'bearer' }).expect(200);
    assert.equal(body.options.length, 7);
    assert.equal(body.options.find(option => option.id === 'upi_100').cost, 19500);
    assert.equal((await PayoutOption.findById('upi_10')).cost, 2500);
    await submit(session, { optionId: 'upi_10', upiId: details.upiId }).expect(422);
  } finally {
    await PayoutOption.updateOne({ _id: 'upi_10' }, { cost: 2400, active: true });
  }
});

test('creates the pending withdrawal, linked debit and new balance together', async () => {
  const session = await demo();
  const { body: { withdrawal } } = await submit(session).expect(201);
  assert.equal(withdrawal.status, 'PENDING');
  assert.equal(withdrawal.amountPaise, 10000);
  assert.equal(await balance(session), 5500);
  const entry = await Ledger.findById(withdrawal.ledgerId);
  assert.deepEqual([entry.type, entry.amount, entry.balanceBefore, entry.balanceAfter], ['DEBIT', 19500, 25000, 5500]);
  assert.equal(String(entry.withdrawalId), withdrawal.id);
  assert.equal(withdrawal.encryptedDestination, undefined);
  const dbRecord = await Withdrawal.findById(withdrawal.id).select('+encryptedDestination');
  const [iv, tag, ciphertext] = dbRecord.encryptedDestination.split('.').map(part => Buffer.from(part, 'base64url'));
  const decipher = createDecipheriv('aes-256-gcm', payoutKey, iv);
  decipher.setAAD(Buffer.from(withdrawal.id));
  decipher.setAuthTag(tag);
  assert.equal(Buffer.concat([decipher.update(ciphertext), decipher.final()]).toString(), details.upiId);
});

test('deducts once for concurrent retries and rejects changed details under the same key', async () => {
  const session = await demo();
  const key = randomUUID();
  const responses = await Promise.all([submit(session, details, key), submit(session, details, key)]);
  assert.deepEqual(responses.map(response => response.status).sort(), [200, 201]);
  assert.equal(responses[0].body.withdrawal.id, responses[1].body.withdrawal.id);
  await submit(session, { ...details, upiId: 'different@sample' }, key).expect(409);
  assert.equal(await balance(session), 5500);
  assert.equal(await Ledger.countDocuments({ userId: session.user.id, type: 'DEBIT' }), 1);
  assert.equal(await Withdrawal.countDocuments({ userId: session.user.id }), 1);
});

test('prevents overspending from separate concurrent withdrawals', async () => {
  const session = await demo();
  const responses = await Promise.all([submit(session), submit(session)]);
  assert.deepEqual(responses.map(response => response.status).sort(), [201, 409]);
  assert.equal(responses.find(response => response.status === 409).body.code, 'INSUFFICIENT_BALANCE');
  assert.equal(await balance(session), 5500);
  assert.equal(await Ledger.countDocuments({ userId: session.user.id, type: 'DEBIT' }), 1);
  assert.equal(await Withdrawal.countDocuments({ userId: session.user.id }), 1);
});

test('rejects overridden prices, stale quotes, invalid destinations and missing keys', async () => {
  const session = await demo();
  await submit(session, { ...details, amount: 1 }).expect(422);
  const changed = await submit(session, { ...details, quotedCost: 1 }).expect(409);
  assert.equal(changed.body.code, 'QUOTE_CHANGED');
  await submit(session, { ...details, upiId: 'bad' }).expect(422);
  await api.post('/api/withdrawals').auth(session.token, { type: 'bearer' }).send(details).expect(422);
  await api.post('/api/withdrawals').auth(session.token, { type: 'bearer' })
    .set('Content-Type', 'application/json').send('{').expect(400);
  assert.equal(await balance(session), 25000);
  assert.equal(await Withdrawal.countDocuments({ userId: session.user.id }), 0);
});

test('requires reviewer access and refunds a rejected withdrawal exactly once', async () => {
  const session = await demo();
  const { body: { withdrawal } } = await submit(session).expect(201);
  const route = `/api/admin/withdrawals/${withdrawal.id}`;
  const decision = { status: 'REJECTED', reason: 'Demo review' };
  await api.patch(route).auth(session.token, { type: 'bearer' }).send(decision).expect(403);
  await api.patch(route).auth(reviewerToken, { type: 'bearer' }).send(decision).expect(403);
  const token = await reviewerSession();
  const reject = () => api.patch(route).auth(token, { type: 'bearer' }).send(decision).expect(200);
  const [first, second] = await Promise.all([reject(), reject()]);
  assert.equal(first.body.withdrawal.status, 'REJECTED');
  assert.equal(first.body.withdrawal.refundLedgerId, second.body.withdrawal.refundLedgerId);
  assert.equal(await balance(session), 25000);
  assert.equal(await Ledger.countDocuments({ withdrawalId: withdrawal.id, type: 'CREDIT' }), 1);
  assert.equal(await WithdrawalEvent.countDocuments({ withdrawalId: withdrawal.id, to: 'REJECTED' }), 1);
});

test('approves a processing withdrawal without returning the debit', async () => {
  const session = await demo();
  const { body: { withdrawal } } = await submit(session).expect(201);
  const token = await reviewerSession();
  const review = status => api.patch(`/api/admin/withdrawals/${withdrawal.id}`)
    .auth(token, { type: 'bearer' }).send({ status });
  await review('APPROVED').expect(409);
  await review('PROCESSING').expect(200);
  const result = await review('APPROVED').expect(200);
  assert.equal(result.body.withdrawal.status, 'APPROVED');
  assert.equal(await balance(session), 5500);
  assert.equal(await Ledger.countDocuments({ withdrawalId: withdrawal.id, type: 'CREDIT' }), 0);
});

test('keeps withdrawal records and their destinations private', async () => {
  const owner = await demo();
  const outsider = await demo();
  const { body: { withdrawal } } = await submit(owner).expect(201);
  const route = `/api/withdrawals/${withdrawal.id}`;
  await api.get(route).auth(outsider.token, { type: 'bearer' }).expect(404);
  const history = await api.get('/api/withdrawals').auth(outsider.token, { type: 'bearer' }).expect(200);
  assert.deepEqual(history.body.records, []);
  const record = await api.get(route).auth(owner.token, { type: 'bearer' }).expect(200);
  assert.equal(record.body.withdrawal.encryptedDestination, undefined);
  assert.equal(record.body.withdrawal.requestFingerprint, undefined);
  assert.equal(record.body.withdrawal.idempotencyKey, undefined);
});

test('rolls back the balance and ledger when saving the pending request fails', async () => {
  const session = await demo();
  const original = Withdrawal.create;
  Withdrawal.create = async () => { throw new Error('Simulated write failure'); };
  try {
    await submit(session).expect(500);
  } finally {
    Withdrawal.create = original;
  }
  assert.equal(await balance(session), 25000);
  assert.equal(await Ledger.countDocuments({ userId: session.user.id, type: 'DEBIT' }), 0);
  assert.equal(await Withdrawal.countDocuments({ userId: session.user.id }), 0);
});

test('checks both quote values and recovers the original receipt by key', async () => {
  const session = (await request(createApp({
    jwtSecret: payoutKey.toString('hex'), payoutKey, demoEnabled: true,
  })).post('/api/auth/demo').set('Idempotency-Key', randomUUID()).expect(201)).body;
  const instance = request(createApp({ jwtSecret: payoutKey.toString('hex'), payoutKey, demoEnabled: true }));
  const key = randomUUID();
  const send = quotedAmountPaise => instance.post('/api/withdrawals')
    .auth(session.token, { type: 'bearer' }).set('Idempotency-Key', key)
    .send({ ...details, quotedAmountPaise });
  const rejected = await send(5000).expect(409);
  assert.equal(rejected.body.code, 'QUOTE_CHANGED');
  assert.equal(await balance(session), 25000);

  const committed = await send(10000).expect(201);
  const receipt = await instance.get('/api/withdrawals/attempt')
    .auth(session.token, { type: 'bearer' }).set('Idempotency-Key', key).expect(200);
  assert.equal(receipt.body.withdrawal.id, committed.body.withdrawal.id);
  await send(10000).expect(200);
  assert.equal(await balance(session), 5500);
});

test('restricts adjustments to the reviewer and records a credit and debit once', async () => {
  const instance = request(createApp({
    jwtSecret: payoutKey.toString('hex'), payoutKey, reviewerToken, demoEnabled: true,
  }));
  const session = (await instance.post('/api/auth/demo').set('Idempotency-Key', randomUUID()).expect(201)).body;
  const adjust = token => instance.post('/api/admin/wallet/' + session.user.id + '/adjustments')
    .auth(token, { type: 'bearer' });
  const entry = { adjustmentId: 'test-adjustment-1', type: 'CREDIT', currency: 'ves', amount: 500, description: 'Test credit' };
  await adjust(session.token).send(entry).expect(403);
  const token = await reviewerSession(instance);
  await adjust(token).send(entry).expect(201);
  await adjust(token).send(entry).expect(200);
  assert.equal(await balance(session), 25500);
  await adjust(token).send({ ...entry, amount: 1000 }).expect(409);
  await adjust(token).send({
    ...entry, adjustmentId: 'test-adjustment-2', type: 'DEBIT', description: 'Test debit',
  }).expect(201);
  assert.equal(await balance(session), 25000);
  assert.equal(await Ledger.countDocuments({ userId: session.user.id, actor: 'review-service' }), 2);
});

test('returns CORS headers only for the configured frontend', async () => {
  const origin = 'https://wallet.example';
  const instance = request(createApp({ jwtSecret: reviewerToken, payoutKey, clientOrigin: origin }));
  const allowed = await instance.options('/api/withdrawals').set('Origin', origin)
    .set('Access-Control-Request-Method', 'POST').expect(204);
  assert.equal(allowed.headers['access-control-allow-origin'], origin);
  const other = await instance.get('/api/health').set('Origin', 'https://other.example').expect(200);
  assert.equal(other.headers['access-control-allow-origin'], undefined);
  const review = await instance.options('/api/admin/withdrawals/example').set('Origin', origin)
    .set('Access-Control-Request-Method', 'PATCH').expect(204);
  assert.match(review.headers['access-control-allow-methods'], /PATCH/);
});

test('reviewer sessions authorize dashboard reads and an atomic refund without exposing UPI data', async () => {
  const instance = request(createApp({
    jwtSecret: reviewerToken, payoutKey, reviewerToken, demoEnabled: true,
  }));
  const { body: owner } = await instance.post('/api/auth/demo').set('Idempotency-Key', randomUUID()).expect(201);
  const { body: other } = await instance.post('/api/auth/demo').set('Idempotency-Key', randomUUID()).expect(201);
  const ownerAuth = route => route.auth(owner.token, { type: 'bearer' });
  const snapshot = () => ownerAuth(instance.get('/api/wallet/snapshot')).expect(200);

  await ownerAuth(instance.post('/api/admin/session')).expect(403);
  await ownerAuth(instance.get('/api/admin/withdrawals')).expect(403);
  const { body: reviewer } = await instance.post('/api/admin/session').auth(reviewerToken, { type: 'bearer' }).expect(200);
  const reviewerAuth = route => route.auth(reviewer.token, { type: 'bearer' });
  await reviewerAuth(instance.get('/api/wallet/snapshot')).expect(401);

  const { body: { withdrawal } } = await ownerAuth(instance.post('/api/withdrawals'))
    .set('Idempotency-Key', randomUUID()).send(details).expect(201);
  const { body: { records } } = await reviewerAuth(instance.get('/api/admin/withdrawals?status=PENDING&limit=50')).expect(200);
  const queued = records.find(item => item.id === withdrawal.id);
  assert.equal(queued.userId, owner.user.id);
  assert.equal(queued.encryptedDestination, undefined);
  assert.equal(queued.upiId, undefined);
  assert.equal(queued.requestFingerprint, undefined);
  await instance.get('/api/withdrawals/' + withdrawal.id).auth(other.token, { type: 'bearer' }).expect(404);

  const pending = (await snapshot()).body;
  assert.equal(pending.wallet.balances.ves, 5500);
  assert.equal(pending.history.records.find(entry => entry._id === withdrawal.ledgerId).status, 'PENDING');
  const { body: pendingMonitor } = await reviewerAuth(instance.get('/api/admin/transactions')
    .query({ userId: owner.user.id })).expect(200);
  assert.equal(pendingMonitor.records.find(entry => entry._id === withdrawal.ledgerId).status, 'PENDING');
  await reviewerAuth(instance.patch('/api/admin/withdrawals/' + withdrawal.id))
    .send({ status: 'PROCESSING', reason: { unexpected: true } }).expect(422);
  const reject = () => reviewerAuth(instance.patch('/api/admin/withdrawals/' + withdrawal.id))
    .send({ status: 'REJECTED', reason: 'Demo refund' }).expect(200);
  const outcomes = await Promise.all([reject(), reject()]);
  assert.equal(outcomes[0].body.withdrawal.refundLedgerId, outcomes[1].body.withdrawal.refundLedgerId);

  const refunded = (await snapshot()).body;
  assert.equal(refunded.wallet.balances.ves, 25000);
  assert.equal(refunded.withdrawals.records[0].status, 'REJECTED');
  assert.equal(refunded.history.records.find(entry => entry._id === withdrawal.ledgerId).status, 'REJECTED');
  assert.equal(refunded.history.records.filter(entry => entry.source === 'WITHDRAWAL_REVERSAL').length, 1);
  const { body: monitor } = await reviewerAuth(instance.get('/api/admin/transactions').query({ userId: owner.user.id })).expect(200);
  assert.ok(monitor.records.every(entry => entry.userId === owner.user.id));
  assert.equal(monitor.records.find(entry => entry._id === withdrawal.ledgerId).status, 'REJECTED');
  assert.equal(monitor.records.find(entry => entry.source === 'WITHDRAWAL_REVERSAL').status, 'POSTED');
  const { body: history } = await ownerAuth(instance.get('/api/wallet/transactions')).expect(200);
  assert.equal(history.records.find(entry => entry._id === withdrawal.ledgerId).status, 'REJECTED');
});

test('requires a short-lived reviewer session, throttles failed logins and audits the configured reviewer ID', async () => {
  const jwtSecret = randomBytes(32).toString('hex');
  const instance = request(createApp({
    jwtSecret, payoutKey, demoEnabled: true,
    reviewerCredentials: { qa_reviewer: reviewerToken },
  }));
  const { body: owner } = await instance.post('/api/auth/demo').set('Idempotency-Key', randomUUID()).expect(201);
  const token = await reviewerSession(instance);
  const { body: { withdrawal } } = await instance.post('/api/withdrawals').auth(owner.token, { type: 'bearer' })
    .set('Idempotency-Key', randomUUID()).send(details).expect(201);
  const review = credential => instance.patch('/api/admin/withdrawals/' + withdrawal.id)
    .auth(credential, { type: 'bearer' }).send({ status: 'PROCESSING' });
  await review(reviewerToken).expect(403);
  await review(token).expect(200);
  assert.equal((await WithdrawalEvent.findOne({ withdrawalId: withdrawal.id, to: 'PROCESSING' })).actor, 'qa_reviewer');
  const { body: { entry } } = await instance.post('/api/admin/wallet/' + owner.user.id + '/adjustments')
    .auth(token, { type: 'bearer' }).send({
      adjustmentId: randomUUID(), currency: 'ves', type: 'CREDIT', amount: 1, description: 'Test credit',
    }).expect(201);
  assert.equal(entry.actor, 'qa_reviewer');
  const session = JSON.parse(Buffer.from(token.split('.')[1], 'base64url'));
  assert.equal(session.exp - session.iat, 1200);
  const rotated = request(createApp({
    jwtSecret, payoutKey, reviewerCredentials: { qa_reviewer: randomBytes(32).toString('hex') },
  }));
  await rotated.get('/api/admin/withdrawals').auth(token, { type: 'bearer' }).expect(403);
  for (let attempt = 0; attempt < 8; attempt++) {
    await instance.post('/api/admin/session').auth('invalid', { type: 'bearer' }).expect(403);
  }
  await instance.post('/api/admin/session').auth(reviewerToken, { type: 'bearer' }).expect(429);
});

test('serializes duplicate approvals and competing terminal decisions and reconciles the ledger', async () => {
  const instance = request(createApp({
    jwtSecret: randomBytes(32).toString('hex'), payoutKey, reviewerToken, demoEnabled: true,
  }));
  const token = await reviewerSession(instance);
  for (const competingStatus of ['APPROVED', 'REJECTED']) {
    const { body: owner } = await instance.post('/api/auth/demo').set('Idempotency-Key', randomUUID()).expect(201);
    const { body: { withdrawal } } = await instance.post('/api/withdrawals').auth(owner.token, { type: 'bearer' })
      .set('Idempotency-Key', randomUUID()).send(details).expect(201);
    const review = (status, reason) => instance.patch('/api/admin/withdrawals/' + withdrawal.id)
      .auth(token, { type: 'bearer' }).send({ status, ...(reason && { reason }) });
    await review('PROCESSING').expect(200);
    const results = await Promise.all([review('APPROVED'), review(competingStatus,
      competingStatus === 'REJECTED' ? 'Concurrent decision' : undefined)]);
    assert.deepEqual(results.map(response => response.status).sort(),
      competingStatus === 'APPROVED' ? [200, 200] : [200, 409]);
    const persisted = await Withdrawal.findById(withdrawal.id).lean();
    const events = await WithdrawalEvent.find({ withdrawalId: withdrawal.id, from: 'PROCESSING' }).lean();
    assert.deepEqual(events.map(event => event.to), [persisted.status]);

    const entries = await Ledger.find({ userId: owner.user.id, currency: 'ves' }).lean();
    const refunds = entries.filter(entry => entry.source === 'WITHDRAWAL_REVERSAL');
    assert.equal(refunds.length, persisted.status === 'REJECTED' ? 1 : 0);
    assert.equal(entries.reduce((net, entry) => net + (entry.type === 'DEBIT' ? -entry.amount : entry.amount), 0),
      await balance(owner));
    assert.equal(await balance(owner), persisted.status === 'REJECTED' ? 25000 : 5500);
  }
});

test('rejects fractional, unsafe, and negative adjustments and reserves room for a pending refund', async () => {
  const instance = request(createApp({
    jwtSecret: randomBytes(32).toString('hex'), payoutKey, reviewerToken, demoEnabled: true,
  }));
  const token = await reviewerSession(instance);
  const { body: owner } = await instance.post('/api/auth/demo').set('Idempotency-Key', randomUUID()).expect(201);
  const adjust = (amount, type = 'CREDIT') => instance.post('/api/admin/wallet/' + owner.user.id + '/adjustments')
    .auth(token, { type: 'bearer' }).send({
      adjustmentId: randomUUID(), currency: 'ves', type, amount, description: 'Amount boundary test',
    });
  for (const value of [0.1, -1, Number.MAX_SAFE_INTEGER + 1]) await adjust(value).expect(422);
  await adjust(25001, 'DEBIT').expect(409);
  const { body: { withdrawal } } = await instance.post('/api/withdrawals').auth(owner.token, { type: 'bearer' })
    .set('Idempotency-Key', randomUUID()).send(details).expect(201);
  await adjust(Number.MAX_SAFE_INTEGER - 24999).expect(409);
  await adjust(Number.MAX_SAFE_INTEGER - 25000).expect(201);
  await instance.patch('/api/admin/withdrawals/' + withdrawal.id).auth(token, { type: 'bearer' })
    .send({ status: 'REJECTED', reason: 'Check the reserved refund headroom' }).expect(200);
  assert.equal(await balance(owner), Number.MAX_SAFE_INTEGER);
  await adjust(1).expect(409);
});

test('enforces reviewer roles, audits decisions, and reconciles all five currency balances', async () => {
  const codes = Object.fromEntries(['observer', 'reviewer', 'admin'].map(role => [role, randomBytes(32).toString('hex')]));
  const instance = request(createApp({
    jwtSecret: randomBytes(32).toString('hex'), payoutKey, demoEnabled: true,
    reviewerCredentials: Object.fromEntries(Object.entries(codes).map(([role, code]) => [role, { code, role }])),
  }));
  const [observer, reviewer, admin] = await Promise.all(Object.values(codes).map(code => reviewerSession(instance, code)));
  const auth = (query, token) => query.auth(token, { type: 'bearer' });
  const { body: owner } = await instance.post('/api/auth/demo').set('Idempotency-Key', randomUUID()).expect(201);
  const apply = (currency, type, token = admin) => auth(
    instance.post('/api/admin/wallet/' + owner.user.id + '/adjustments'), token,
  ).send({ adjustmentId: randomUUID(), amount: 1, currency, type, description: 'Currency test' });

  await auth(instance.get('/api/admin/withdrawals'), observer).expect(200);
  await apply('gems', 'CREDIT', observer).expect(403);
  await apply('gems', 'CREDIT', reviewer).expect(403);
  const before = (await Wallet.findById(owner.user.id).lean()).balances;
  for (const currency of Object.keys(before)) {
    await apply(currency, 'CREDIT').expect(201);
    await apply(currency, 'DEBIT').expect(201);
  }
  await apply('unknown', 'CREDIT').expect(422);

  await PayoutOption.create({ _id: 'upi_sves_test', currency: 'sves', cost: 1000, method: 'upi', amountPaise: 1000, active: true });
  try {
    const { body: { withdrawal } } = await auth(instance.post('/api/withdrawals'), owner.token)
      .set('Idempotency-Key', randomUUID()).send({ optionId: 'upi_sves_test', upiId: 'review@sample' }).expect(201);
    assert.equal((await Wallet.findById(owner.user.id).lean()).balances.sves, before.sves - 1000);
    const route = '/api/admin/withdrawals/' + withdrawal.id;
    await auth(instance.patch(route), observer).send({ status: 'PROCESSING' }).expect(403);
    const cancel = () => auth(instance.patch(route), reviewer).send({ status: 'CANCELLED', reason: 'Test cancellation' });
    await Promise.all([cancel().expect(200), cancel().expect(200)]);
    await auth(instance.get(route + '/events'), observer).expect(403);
    const { body: events } = await auth(instance.get(route + '/events?limit=1'), reviewer).expect(200);
    const { body: following } = await auth(instance.get(route + '/events?limit=1&page=2'), reviewer).expect(200);
    assert.equal(events.hasMore, true);
    assert.deepEqual(following.records.map(event => [event.actor, event.from, event.to]), [['reviewer', 'PENDING', 'CANCELLED']]);
    assert.equal(await Ledger.countDocuments({ withdrawalId: withdrawal.id, source: 'WITHDRAWAL_REVERSAL', currency: 'sves' }), 1);
  } finally {
    await PayoutOption.deleteOne({ _id: 'upi_sves_test' });
  }

  const { body: { wallet } } = await auth(instance.get('/api/wallet'), owner.token).expect(200);
  const entries = await Ledger.find({ userId: owner.user.id }).lean();
  for (const [currency, expected] of Object.entries(before)) {
    const total = entries.filter(entry => entry.currency === currency)
      .reduce((sum, entry) => sum + (entry.type === 'DEBIT' ? -entry.amount : entry.amount), 0);
    assert.equal(wallet.balances[currency], expected);
    assert.equal(wallet.balances[currency], total);
  }
});

test('covers every supported review transition, terminal replays and ledger reconciliation', async () => {
  const instance = request(createApp({
    jwtSecret: randomBytes(32).toString('hex'), payoutKey, reviewerToken, demoEnabled: true,
  }));
  const token = await reviewerSession(instance);
  const cases = [
    ['PENDING', 'REJECTED'],
    ['PENDING', 'CANCELLED'],
    ['PROCESSING', 'APPROVED'],
    ['PROCESSING', 'REJECTED'],
    ['PROCESSING', 'CANCELLED'],
  ];

  for (const [from, status] of cases) {
    const { body: owner } = await instance.post('/api/auth/demo').set('Idempotency-Key', randomUUID()).expect(201);
    const path = '/api/withdrawals';
    const key = randomUUID();
    const send = () => instance.post(path).auth(owner.token, { type: 'bearer' })
      .set('Idempotency-Key', key).send(details);
    const { body: { withdrawal } } = await send().expect(201);
    assert.equal((await reconcileWallet(owner.user.id)).consistent, true);
    const review = next => instance.patch('/api/admin/withdrawals/' + withdrawal.id)
      .auth(token, { type: 'bearer' })
      .send({ status: next, ...(['REJECTED', 'CANCELLED'].includes(next) && { reason: 'Synthetic state transition' }) });

    if (from === 'PROCESSING') {
      await review('APPROVED').expect(409);
      await review('PROCESSING').expect(200);
      await review('PROCESSING').expect(200);
      assert.equal((await reconcileWallet(owner.user.id)).consistent, true);
      assert.equal(await WithdrawalEvent.countDocuments({ withdrawalId: withdrawal.id, to: 'PROCESSING' }), 1);
    }

    const decisions = await Promise.all([review(status).expect(200), review(status).expect(200)]);
    assert.ok(decisions.every(result => result.body.withdrawal.status === status));
    for (const other of ['PROCESSING', 'APPROVED', 'REJECTED', 'CANCELLED'].filter(value => value !== status)) {
      await review(other).expect(409);
    }
    const replay = await send().expect(200);
    assert.equal(replay.body.withdrawal.id, withdrawal.id);
    assert.equal(replay.body.withdrawal.status, status);
    assert.equal(await WithdrawalEvent.countDocuments({ withdrawalId: withdrawal.id, from, to: status }), 1);

    const entries = await Ledger.find({ userId: owner.user.id, currency: 'ves' }).lean();
    const debits = entries.filter(entry => entry.source === 'WITHDRAWAL');
    const refunds = entries.filter(entry => entry.source === 'WITHDRAWAL_REVERSAL');
    assert.equal(debits.length, 1);
    assert.equal(refunds.length, status === 'APPROVED' ? 0 : 1);
    if (refunds.length) {
      assert.equal(refunds[0].amount, 19500);
      assert.equal(String(refunds[0]._id), String(replay.body.withdrawal.refundLedgerId));
    }
    const net = entries.reduce((sum, entry) => sum + (entry.type === 'DEBIT' ? -entry.amount : entry.amount), 0);
    assert.equal(net, await balance(owner));
    assert.equal(net, status === 'APPROVED' ? 5500 : 25000);
    assert.deepEqual(await reconcileWallet(owner.user.id), { found: true, consistent: true, issues: [] });
  }
});

test('rolls back a refund on audit write failure and the database rejects a duplicate credit', async t => {
  const instance = request(createApp({
    jwtSecret: randomBytes(32).toString('hex'), payoutKey, reviewerToken, demoEnabled: true,
  }));
  const token = await reviewerSession(instance);
  const { body: owner } = await instance.post('/api/auth/demo').set('Idempotency-Key', randomUUID()).expect(201);
  const { body: { withdrawal } } = await instance.post('/api/withdrawals').auth(owner.token, { type: 'bearer' })
    .set('Idempotency-Key', randomUUID()).send(details).expect(201);
  const query = { withdrawalId: withdrawal.id, source: 'WITHDRAWAL_REVERSAL' };
  const reject = () => instance.patch('/api/admin/withdrawals/' + withdrawal.id)
    .auth(token, { type: 'bearer' }).send({ status: 'REJECTED', reason: 'Synthetic rollback check' });
  const failAudit = t.mock.method(WithdrawalEvent, 'create', async () => { throw new Error('Injected refund audit failure'); });
  try {
    await reject().expect(500);
    assert.equal(await balance(owner), 5500);
    assert.equal((await Withdrawal.findById(withdrawal.id)).status, 'PENDING');
    assert.equal(await Ledger.countDocuments(query), 0);
    assert.equal(await WithdrawalEvent.countDocuments({ withdrawalId: withdrawal.id, to: 'REJECTED' }), 0);
    assert.equal((await reconcileWallet(owner.user.id)).consistent, true);
  } finally {
    failAudit.mock.restore();
  }
  await reject().expect(200);
  const refund = await Ledger.findOne(query).lean();
  const { _id, ...duplicate } = refund;
  await assert.rejects(Ledger.create(duplicate), { code: 11000 });
  assert.equal(await Ledger.countDocuments(query), 1);
  assert.equal(await balance(owner), 25000);
  assert.equal((await reconcileWallet(owner.user.id)).consistent, true);
});

test('reconciles a refund and a replayed adjustment during concurrent writes', async () => {
  const instance = request(createApp({
    jwtSecret: randomBytes(32).toString('hex'), payoutKey, reviewerToken, demoEnabled: true,
  }));
  const { body: owner } = await instance.post('/api/auth/demo').set('Idempotency-Key', randomUUID()).expect(201);
  const token = await reviewerSession(instance);
  const { body: { withdrawal } } = await instance.post('/api/withdrawals').auth(owner.token, { type: 'bearer' })
    .set('Idempotency-Key', randomUUID()).send(details).expect(201);
  const adjustmentId = randomUUID();
  const adjust = () => instance.post('/api/admin/wallet/' + owner.user.id + '/adjustments').auth(token, { type: 'bearer' })
    .send({ adjustmentId, currency: 'ves', type: 'CREDIT', amount: 300, description: 'Concurrent QA credit' });
  const reject = () => instance.patch('/api/admin/withdrawals/' + withdrawal.id).auth(token, { type: 'bearer' })
    .send({ status: 'REJECTED', reason: 'Concurrent QA refund' });
  const results = await Promise.all([adjust(), adjust(), reject().expect(200), reject().expect(200),
    ...Array.from({ length: 4 }, () => reconcileWallet(owner.user.id))]);

  assert.deepEqual(results.slice(0, 2).map(response => response.status).sort(), [200, 201]);
  assert.ok(results.slice(4).every(report => report.consistent));
  assert.equal(await balance(owner), 25300);
  assert.equal(await Ledger.countDocuments({ userId: owner.user.id, adjustmentId }), 1);
  assert.equal(await Ledger.countDocuments({ withdrawalId: withdrawal.id, source: 'WITHDRAWAL_REVERSAL' }), 1);
  assert.equal((await reconcileWallet(owner.user.id)).consistent, true);
});

test('reports balance drift and a broken refund link without modifying the wallet or ledger', async () => {
  const instance = request(createApp({
    jwtSecret: randomBytes(32).toString('hex'), payoutKey, reviewerToken, demoEnabled: true,
  }));
  const { body: owner } = await instance.post('/api/auth/demo').set('Idempotency-Key', randomUUID()).expect(201);
  const token = await reviewerSession(instance);
  const { body: { withdrawal } } = await instance.post('/api/withdrawals').auth(owner.token, { type: 'bearer' })
    .set('Idempotency-Key', randomUUID()).send(details).expect(201);
  await instance.patch('/api/admin/withdrawals/' + withdrawal.id).auth(token, { type: 'bearer' })
    .send({ status: 'REJECTED', reason: 'Synthetic reconciliation check' }).expect(200);
  await Wallet.updateOne({ _id: owner.user.id }, { $inc: { 'balances.gems': 1 } });
  await Withdrawal.updateOne({ _id: withdrawal.id }, { $unset: { refundLedgerId: 1 } });

  assert.deepEqual(await reconcileWallet(owner.user.id), {
    found: true,
    consistent: false,
    issues: [
      { code: 'BALANCE_MISMATCH', currency: 'gems', balance: 101, ledgerTotal: '100' },
      { code: 'WITHDRAWAL_REFUND_MISMATCH', withdrawalId: withdrawal.id },
    ],
  });
  assert.equal((await Wallet.findById(owner.user.id)).balances.gems, 101);
  assert.equal((await Withdrawal.findById(withdrawal.id)).refundLedgerId, undefined);
  assert.equal(await Ledger.countDocuments({ withdrawalId: withdrawal.id, source: 'WITHDRAWAL_REVERSAL' }), 1);
});

test('applies current reviewer permissions even to an existing signed session', async () => {
  const config = { jwtSecret: randomBytes(32).toString('hex'), payoutKey, demoEnabled: true };
  const withRole = role => request(createApp({
    ...config, reviewerCredentials: { verify_role: { code: reviewerToken, role } },
  }));
  const admin = withRole('admin');
  const token = await reviewerSession(admin);
  const { body: owner } = await admin.post('/api/auth/demo').set('Idempotency-Key', randomUUID()).expect(201);
  const { body: { withdrawal } } = await admin.post('/api/withdrawals').auth(owner.token, { type: 'bearer' })
    .set('Idempotency-Key', randomUUID()).send(details).expect(201);

  const observer = withRole('observer');
  await observer.get('/api/admin/withdrawals').auth(token, { type: 'bearer' }).expect(200);
  const { body } = await observer.patch('/api/admin/withdrawals/' + withdrawal.id)
    .auth(token, { type: 'bearer' }).send({ status: 'REJECTED', reason: 'Must be denied' }).expect(403);
  assert.equal(body.code, 'REVIEWER_PERMISSION_DENIED');
  await observer.get('/api/admin/withdrawals/' + withdrawal.id + '/events')
    .auth(token, { type: 'bearer' }).expect(403);
  await observer.post('/api/admin/wallet/' + owner.user.id + '/adjustments')
    .auth(token, { type: 'bearer' }).send({
      adjustmentId: randomUUID(), currency: 'ves', type: 'CREDIT', amount: 1, description: 'Must be denied',
    }).expect(403);
  assert.equal((await Withdrawal.findById(withdrawal.id)).status, 'PENDING');
  assert.equal(await balance(owner), 5500);
});

test('rejects competing withdrawal keys while a withdrawal is open and supports safe owner cancellation', async () => {
  const instance = request(createApp({ jwtSecret: randomBytes(32).toString('hex'), payoutKey, reviewerToken, demoEnabled: true }));
  const owner = (await instance.post('/api/auth/demo').set('Idempotency-Key', randomUUID()).expect(201)).body;
  const send = () => instance.post('/api/withdrawals').auth(owner.token, { type: 'bearer' })
    .set('Idempotency-Key', randomUUID()).send({ optionId: 'upi_10', upiId: details.upiId });
  const results = await Promise.all([send(), send()]);
  assert.deepEqual(results.map(result => result.status).sort(), [201, 409]);
  assert.equal(results.find(result => result.status === 409).body.code, 'WITHDRAWAL_IN_PROGRESS');
  const { withdrawal } = results.find(result => result.status === 201).body;
  const cancel = () => instance.post('/api/withdrawals/' + withdrawal.id + '/cancel')
    .auth(owner.token, { type: 'bearer' }).expect(200);
  const outsider = (await instance.post('/api/auth/demo').set('Idempotency-Key', randomUUID()).expect(201)).body;
  await instance.post('/api/withdrawals/' + withdrawal.id + '/cancel').auth(outsider.token, { type: 'bearer' }).expect(404);
  await Promise.all([cancel(), cancel()]);
  assert.equal(await balance(owner), 25000);
  assert.equal(await Ledger.countDocuments({ withdrawalId: withdrawal.id, source: 'WITHDRAWAL_REVERSAL' }), 1);
  const next = (await send().expect(201)).body.withdrawal;
  const token = await reviewerSession(instance);
  await instance.patch('/api/admin/withdrawals/' + next.id).auth(token, { type: 'bearer' })
    .send({ status: 'PROCESSING' }).expect(200);
  await instance.post('/api/withdrawals/' + next.id + '/cancel').auth(owner.token, { type: 'bearer' }).expect(409);
  assert.equal(await balance(owner), 22600);
});

test('serializes retirement with a racing submission and recovers the original receipt if it committed', async () => {
  const instance = request(createApp({ jwtSecret: randomBytes(32).toString('hex'), payoutKey, demoEnabled: true }));
  const owner = (await instance.post('/api/auth/demo').set('Idempotency-Key', randomUUID()).expect(201)).body;
  const key = randomUUID();
  const send = () => instance.post('/api/withdrawals').auth(owner.token, { type: 'bearer' }).set('Idempotency-Key', key).send(details);
  const retire = () => instance.post('/api/withdrawals/attempt/retire').auth(owner.token, { type: 'bearer' })
    .set('Idempotency-Key', key).expect(200);
  const [sent, retired] = await Promise.all([send(), retire()]);
  if (sent.status === 201) {
    assert.equal(retired.body.withdrawal.id, sent.body.withdrawal.id);
    await send().expect(200);
    assert.equal(await balance(owner), 5500);
  } else {
    assert.equal(sent.status, 409);
    assert.equal(sent.body.code, 'WITHDRAWAL_ATTEMPT_RETIRED');
    assert.equal(retired.body.retired, true);
    await send().expect(409);
    assert.equal(await balance(owner), 25000);
  }
});

test('replays a prior withdrawal after key rotation and limits a reviewer to assigned wallets', async () => {
  const jwtSecret = randomBytes(32).toString('hex');
  const initial = request(createApp({ jwtSecret, payoutKey, demoEnabled: true }));
  const create = async () => (await initial.post('/api/auth/demo').set('Idempotency-Key', randomUUID()).expect(201)).body;
  const [owner, other] = await Promise.all([create(), create()]);
  const key = randomUUID();
  const requestPayout = (instance, body = details) => instance.post('/api/withdrawals')
    .auth(owner.token, { type: 'bearer' }).set('Idempotency-Key', key).send(body);
  const { withdrawal } = (await requestPayout(initial).expect(201)).body;
  const rotated = request(createApp({
    jwtSecret, demoEnabled: true, payoutKey: randomBytes(32), payoutKeyVersion: 'v2',
    previousPayoutKeys: { v1: payoutKey },
    reviewerCredentials: { qa: { code: reviewerToken, role: 'admin', walletIds: [other.user.id] } },
  }));
  assert.equal((await requestPayout(rotated).expect(200)).body.withdrawal.id, withdrawal.id);
  await requestPayout(rotated, { ...details, upiId: 'other@sample' }).expect(409);
  const reviewer = await reviewerSession(rotated);
  const query = route => rotated.get(route).auth(reviewer, { type: 'bearer' });
  assert.deepEqual((await query('/api/admin/withdrawals').expect(200)).body.records, []);
  await query('/api/admin/transactions?userId=' + owner.user.id).expect(404);
  await query('/api/admin/withdrawals/' + withdrawal.id + '/events').expect(404);
  await rotated.patch('/api/admin/withdrawals/' + withdrawal.id).auth(reviewer, { type: 'bearer' })
    .send({ status: 'PROCESSING' }).expect(404);
  await rotated.post('/api/admin/wallet/' + owner.user.id + '/adjustments').auth(reviewer, { type: 'bearer' }).expect(404);
  await rotated.post('/api/admin/session/end').auth(reviewer, { type: 'bearer' }).expect(204);
  await query('/api/admin/withdrawals').expect(403);
});
