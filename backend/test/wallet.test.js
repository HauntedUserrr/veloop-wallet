import assert from 'node:assert/strict';
import { createHmac, randomBytes, randomUUID } from 'node:crypto';
import { after, before, test } from 'node:test';
import mongoose from 'mongoose';
import jwt from 'jsonwebtoken';
import { generateKeyPair, SignJWT } from 'jose';
import { MongoMemoryReplSet } from 'mongodb-memory-server';
import request from 'supertest';
import { createApp } from '../src/app.js';
import { connectDatabase, DemoBudget, Ledger, PayoutNotice, User, Wallet } from '../src/models.js';
import { createSandboxPayoutInbox } from '../src/payout-inbox.js';
import { createPlatformIdentityVerifier, createPlatformReviewerVerifier, platformIdentityFromEnv } from '../src/platform-identity.js';
import { adjustWallet } from '../src/adjustment.js';
import { reconcileWallet } from '../src/ledger-reconciliation.js';

const jwtSecret = randomBytes(32).toString('hex');
const api = request(createApp({ jwtSecret, demoEnabled: true }));
let mongo;

before(async () => {
  mongo = await MongoMemoryReplSet.create({
    binary: { version: '8.0.12' }, replSet: { count: 1, storageEngine: 'wiredTiger' },
  });
  await connectDatabase(mongo.getUri('wallet_tests'));
});

after(async () => {
  await mongoose.disconnect();
  await mongo?.stop();
});

async function signIn() {
  const { body } = await api.post('/api/auth/demo').set('Idempotency-Key', randomUUID()).expect(201);
  return body;
}

test('accepts signed sandbox payout notices once and never applies a wallet credit from a notification', async () => {
  const { platformIdentity } = await platformFixture();
  const webhookSecret = randomBytes(32).toString('hex');
  const merchantId = 'acc_fixture';
  const sandboxPayoutInbox = createSandboxPayoutInbox({ webhookSecret, merchantId });
  const instance = request(createApp({ jwtSecret, platformIdentity, sandboxPayoutInbox }));
  const route = '/api/platform/payouts/razorpay-test/webhook';
  const id = randomUUID();
  const notice = { account_id: merchantId, event: 'payout.reversed', payload: { payout: { entity: { id: 'pout_fixture' } } } };
  const send = (body, eventId, validSignature = true) => {
    const raw = JSON.stringify(body);
    return instance.post(route).set('Content-Type', 'application/json').set('X-Razorpay-Event-Id', eventId)
      .set('X-Razorpay-Signature', createHmac('sha256', validSignature ? webhookSecret : 'wrong').update(raw).digest('hex'))
      .send(raw);
  };
  const ledgerBefore = await Ledger.countDocuments();
  await send(notice, id, false).expect(400);
  await send({ ...notice, account_id: 'acc_other' }, id).expect(400);
  await Promise.all([send(notice, id).expect(204), send(notice, id).expect(204)]);
  await send(notice, randomUUID()).expect(204);
  await send({ ...notice, event: 'payout.processed' }, id).expect(409);
  assert.equal(await PayoutNotice.countDocuments({ providerId: 'pout_fixture' }), 1);
  assert.equal(await Ledger.countDocuments(), ledgerBefore);
  await api.post(route).send(notice).expect(404);
});

async function platformFixture() {
  const issuer = 'https://issuer.example.test/';
  const audience = 'https://wallet.example.test';
  const clientId = 'staging-wallet-client';
  const { privateKey, publicKey } = await generateKeyPair('RS256');
  const platformIdentity = createPlatformIdentityVerifier({ issuer, audience, clientId, keys: publicKey });
  const rewardsIdentity = createPlatformIdentityVerifier({
    issuer, audience, clientId: 'rewards-service', keys: publicKey, scope: 'wallet:rewards:write',
  });
  const platformReviewer = createPlatformReviewerVerifier({
    issuer, audience, clientId, keys: publicKey, reviewerGroup: 'staging-wallet-reviewers',
  });
  const instance = request(createApp({ jwtSecret, platformIdentity, rewardsIdentity, platformReviewer, reviewerToken: randomUUID() }));
  const accessToken = ({ subject = randomUUID(), tokenType = 'at+jwt', claims = {}, expiration = '10m',
    key = privateKey, tokenIssuer = issuer, tokenAudience = audience } = {}) =>
    new SignJWT({ scope: 'wallet:read', client_id: clientId, ...claims })
      .setProtectedHeader({ alg: 'RS256', typ: tokenType }).setJti(randomUUID()).setSubject(subject)
      .setIssuer(tokenIssuer).setAudience(tokenAudience).setIssuedAt().setExpirationTime(expiration).sign(key);
  return { instance, accessToken, platformIdentity };
}

test('allows a platform reviewer to read only wallets assigned by the signed identity provider', async () => {
  const { instance, accessToken } = await platformFixture();
  const member = await accessToken();
  const enroll = async () => (await instance.post('/api/auth/platform')
    .auth(await accessToken(), { type: 'bearer' }).expect(201)).body.user.id;
  const walletId = await enroll();
  const otherId = await enroll();
  const wallet = id => '/api/platform/review/wallets/' + id + '/snapshot';
  const read = (token, id) => instance.get(wallet(id)).auth(token, { type: 'bearer' });
  const claims = { scope: 'wallet:review', groups: ['staging-wallet-reviewers'], wallet_ids: [walletId] };
  const reviewer = await accessToken({ claims });
  await read(member, walletId).expect(403);
  await read(await accessToken({ claims: { ...claims, groups: ['other-group'] } }), walletId).expect(403);
  await read(await accessToken({ claims: { ...claims, wallet_ids: [42] } }), walletId).expect(403);
  const { body } = await read(reviewer, walletId).expect(200);
  assert.equal(body.wallet.balances.ves, 0);
  await read(reviewer, otherId).expect(404);
  await instance.patch(wallet(walletId)).auth(reviewer, { type: 'bearer' }).expect(404);
  const demoApi = request(createApp({ jwtSecret, demoEnabled: true }));
  const { body: demo } = await demoApi.post('/api/auth/demo').set('Idempotency-Key', randomUUID()).expect(201);
  const demoAssignment = await accessToken({ claims: { ...claims, wallet_ids: [demo.user.id] } });
  await read(demoAssignment, demo.user.id).expect(404);
});

test('posts one platform credit per rewards event and reconciles both wallets after retries', async () => {
  const { instance, accessToken } = await platformFixture();
  const owner = await accessToken();
  const other = await accessToken();
  const machine = await accessToken({ claims: { client_id: 'rewards-service', scope: 'wallet:rewards:write' } });
  const wrongScope = await accessToken({ claims: { client_id: 'rewards-service' } });
  const enroll = token => instance.post('/api/auth/platform').auth(token, { type: 'bearer' });
  const walletId = (await enroll(owner).expect(201)).body.user.id;
  const otherId = (await enroll(other).expect(201)).body.user.id;
  const reward = { walletId, eventId: randomUUID(), currency: 'gems', amount: 32 };
  const send = (token, body = reward) => instance.post('/api/platform/rewards').auth(token, { type: 'bearer' }).send(body);

  await send(owner).expect(401);
  await send(wrongScope).expect(403);
  await enroll(machine).expect(401);
  await send(machine, { ...reward, amount: -10 }).expect(422);
  await send(machine, { ...reward, walletId: new mongoose.Types.ObjectId().toString() }).expect(404);
  const attempts = await Promise.all([send(machine), send(machine)]);
  assert.deepEqual(attempts.map(result => result.status).sort(), [200, 201]);
  assert.equal(attempts[0].body.ledgerId, attempts[1].body.ledgerId);
  await send(machine, { ...reward, amount: 33 }).expect(409);
  await send(machine, { ...reward, walletId: otherId }).expect(409);
  const crossWalletEvent = randomUUID();
  const simultaneous = await Promise.all([
    send(machine, { ...reward, eventId: crossWalletEvent }),
    send(machine, { ...reward, eventId: crossWalletEvent, walletId: otherId }),
  ]);
  assert.deepEqual(simultaneous.map(result => result.status).sort(), [201, 409]);

  const wallets = await Wallet.find({ _id: { $in: [walletId, otherId] } }).lean();
  assert.equal(wallets.reduce((sum, wallet) => sum + wallet.balances.gems, 0), 64);
  assert.equal(await Ledger.countDocuments({ source: 'PLATFORM_REWARD', userId: { $in: [walletId, otherId] } }), 2);
  for (const id of [walletId, otherId]) assert.equal((await reconcileWallet(id)).consistent, true);
});

test('enrolls one real account wallet without demo credits and scopes the ledger to verified ownership', async () => {
  const { instance, accessToken } = await platformFixture();
  const subject = randomUUID();
  const owner = await accessToken({ subject });
  const refreshed = await accessToken({ subject });
  const other = await accessToken();
  await instance.get('/api/wallet').auth(owner, { type: 'bearer' }).expect(404);
  const enroll = token => instance.post('/api/auth/platform').auth(token, { type: 'bearer' });
  const attempts = await Promise.all([enroll(owner), enroll(refreshed)]);
  assert.deepEqual(attempts.map(response => response.status).sort(), [200, 201]);
  const id = attempts[0].body.user.id;
  assert.equal(attempts[1].body.user.id, id);
  assert.equal((await User.findById(id)).demo, false);
  assert.equal(await Ledger.countDocuments({ userId: id }), 0);
  const { body: { wallet } } = await instance.get('/api/wallet').auth(owner, { type: 'bearer' }).expect(200);
  assert.deepEqual(wallet.balances, { ves: 0, sves: 0, gems: 0, tokens: 0, spins: 0 });

  const second = await enroll(other).expect(201);
  assert.notEqual(second.body.user.id, id);
  await adjustWallet(second.body.user.id, {
    adjustmentId: randomUUID(), currency: 'gems', type: 'CREDIT', amount: 12, description: 'Isolated test reward',
  }, 'test-reward-service');
  const snapshot = token => instance.get('/api/wallet/snapshot?currency=gems').auth(token, { type: 'bearer' }).expect(200);
  assert.equal((await snapshot(owner)).body.history.records.length, 0);
  assert.equal((await snapshot(other)).body.wallet.balances.gems, 12);
  await instance.post('/api/withdrawals').auth(owner, { type: 'bearer' }).expect(403);
  await instance.get('/api/payout/options').auth(owner, { type: 'bearer' }).expect(403);
  await instance.post('/api/admin/session').auth(owner, { type: 'bearer' }).expect(404);
  await instance.post('/api/auth/demo').set('Idempotency-Key', randomUUID()).expect(404);
});

test('requires the approved token issuer, audience, signature and wallet scope for platform enrollment', async () => {
  const { instance, accessToken, platformIdentity } = await platformFixture();
  const { privateKey } = await generateKeyPair('RS256');
  const enroll = token => instance.post('/api/auth/platform').auth(token, { type: 'bearer' });
  await enroll(await accessToken({ tokenType: 'JWT' })).expect(401);
  await enroll(await accessToken({ key: privateKey })).expect(401);
  await enroll(await accessToken({ tokenIssuer: 'https://other.example.test/' })).expect(401);
  await enroll(await accessToken({ tokenAudience: 'another-api' })).expect(401);
  await enroll(await accessToken({ claims: { client_id: 'other-client' } })).expect(401);
  await enroll(await accessToken({ expiration: '45m' })).expect(401);
  await enroll(await accessToken({ expiration: '1m ago' })).expect(401);
  await enroll(await accessToken({ claims: { scope: 'other:read' } })).expect(403);
  await enroll(jwt.sign({ sub: randomUUID() }, jwtSecret)).expect(401);
  assert.throws(() => createApp({ jwtSecret, demoEnabled: true, platformIdentity }), /separate API instances/);
  assert.throws(() => platformIdentityFromEnv({ WALLET_IDENTITY_ISSUER: 'https://issuer.example.test' }), /all four/);
});

test('creates the wallet from its opening ledger entries', async () => {
  const { token } = await signIn();
  const { body: { wallet } } = await api.get('/api/wallet').auth(token, { type: 'bearer' }).expect(200);
  const { body } = await api.get('/api/wallet/transactions').auth(token, { type: 'bearer' }).expect(200);
  const totals = { ves: 0, sves: 0, gems: 0, tokens: 0, spins: 0 };
  for (const entry of body.records.toReversed()) {
    assert.equal(entry.balanceBefore, totals[entry.currency]);
    totals[entry.currency] += entry.amount;
    assert.equal(entry.balanceAfter, totals[entry.currency]);
  }
  assert.equal(body.records.length, 8);
  assert.deepEqual(totals, { ves: 25000, sves: 5000, gems: 100, tokens: 500, spins: 3 });
  assert.deepEqual(wallet.balances, totals);
});

test('rejects wallet and ledger reads without a valid token', async () => {
  await api.get('/api/wallet').expect(401);
  await api.get('/api/wallet/transactions').auth('invalid', { type: 'bearer' }).expect(401);
});

test('keeps each demo ledger scoped to its signed-in owner', async () => {
  const owner = await signIn();
  const other = await signIn();
  const { body } = await api.get('/api/wallet/transactions').auth(owner.token, { type: 'bearer' }).expect(200);
  assert.ok(body.records.every(record => record.userId === owner.user.id));
  await api.get('/api/wallet/transactions').query({ userId: other.user.id })
    .auth(owner.token, { type: 'bearer' }).expect(422);
});

test('paginates without duplicating entries and validates page limits', async () => {
  const { token } = await signIn();
  const history = (page, limit) => api.get('/api/wallet/transactions')
    .auth(token, { type: 'bearer' }).query({ page, limit });
  const first = (await history(1, 5).expect(200)).body;
  const second = (await history(2, 5).expect(200)).body;
  assert.equal(first.hasMore, true);
  assert.equal(second.hasMore, false);
  assert.equal(new Set([...first.records, ...second.records].map(row => row._id)).size, 8);
  await history(0, 5).expect(422);
  await history(1, 51).expect(422);
});

test('a ledger write failure rolls back the demo user and wallet', async () => {
  const oldInsert = Ledger.insertMany;
  const usersBefore = await User.countDocuments();
  const walletsBefore = await Wallet.countDocuments();
  const day = new Date().toISOString().slice(0, 10);
  const { issued = 0 } = await DemoBudget.findById(day).lean() ?? {};
  Ledger.insertMany = async () => { throw new Error('Test ledger failure'); };
  try {
    await api.post('/api/auth/demo').set('Idempotency-Key', randomUUID()).expect(500);
  } finally {
    Ledger.insertMany = oldInsert;
  }
  assert.equal(await User.countDocuments(), usersBefore);
  assert.equal(await Wallet.countDocuments(), walletsBefore);
  assert.equal((await DemoBudget.findById(day)).issued, issued);
});

test('demo sign-in can be disabled', async () => {
  await request(createApp({ jwtSecret })).post('/api/auth/demo').expect(404);
});

test('reopens the same demo wallet under concurrent sign-ins without granting credits twice', async () => {
  const key = randomUUID();
  const signInFrom = (instance, id = key) => instance.post('/api/auth/demo').set('Idempotency-Key', id);
  const otherInstance = request(createApp({ jwtSecret, demoEnabled: true }));
  await api.post('/api/auth/demo').expect(422);
  const results = await Promise.all([signInFrom(api), signInFrom(otherInstance)]);
  assert.deepEqual(results.map(response => response.status).sort(), [200, 201]);
  assert.equal(results[0].body.user.id, results[1].body.user.id);

  const { user } = (await signInFrom(otherInstance, key.toUpperCase()).expect(200)).body;
  assert.equal(user.id, results[0].body.user.id);
  assert.equal(await Ledger.countDocuments({ userId: user.id }), 8);
  assert.equal((await Wallet.findById(user.id)).balances.ves, 25000);
});

test('enforces one shared daily issuance budget across app instances and permits re-entry', async () => {
  const day = new Date().toISOString().slice(0, 10);
  const { issued = 0 } = await DemoBudget.findById(day).lean() ?? {};
  const clients = [0, 1].map(() => request(createApp({
    jwtSecret, demoEnabled: true, demoDailyLimit: issued + 1,
  })));
  const keys = [randomUUID(), randomUUID()];
  const attempts = await Promise.all(clients.map((instance, i) =>
    instance.post('/api/auth/demo').set('Idempotency-Key', keys[i])));
  assert.deepEqual(attempts.map(response => response.status).sort(), [201, 429]);
  assert.equal(attempts.find(response => response.status === 429).body.code, 'DEMO_QUOTA_REACHED');
  const winner = attempts.findIndex(response => response.status === 201);
  await clients[1 - winner].post('/api/auth/demo').set('Idempotency-Key', keys[winner]).expect(200);
  assert.equal((await DemoBudget.findById(day)).issued, issued + 1);
});

test('requires a correctly scoped, expiring JWT for a demo wallet', async () => {
  const current = await signIn();
  const signed = (secret, { expiresIn = '2h', ...options } = {}) => jwt.sign({}, secret, {
    subject: current.user.id, algorithm: 'HS256', issuer: 'veloop-wallet',
    audience: 'wallet-api', ...(expiresIn !== null && { expiresIn }), ...options,
  });
  for (const token of [
    signed(jwtSecret, { expiresIn: -1 }),
    signed(jwtSecret, { audience: 'wallet-review' }),
    signed(jwtSecret, { issuer: 'other-service' }),
    signed(jwtSecret, { expiresIn: null }),
    signed(randomBytes(32).toString('hex')),
  ]) {
    await api.get('/api/wallet').auth(token, { type: 'bearer' }).expect(401);
  }
  await request(createApp({ jwtSecret })).get('/api/wallet').auth(current.token, { type: 'bearer' }).expect(401);
  await api.get('/api/wallet').auth(current.token, { type: 'bearer' }).expect(200);
});

test('paginates a currency ledger by cursor without duplicates when new entries arrive', async () => {
  const owner = await signIn();
  const other = await signIn();
  const history = (token, query) => api.get('/api/wallet/transactions')
    .auth(token, { type: 'bearer' }).query(query);
  const { body: first } = await history(owner.token, { currency: 'ves', limit: 2 }).expect(200);
  const newest = first.records[0];
  await Ledger.create({
    userId: owner.user.id, currency: 'ves', type: 'CREDIT', amount: 1,
    balanceBefore: 25000, balanceAfter: 25001, createdAt: new Date(new Date(newest.createdAt).getTime() + 1000),
    source: 'TEST', description: 'Insert a newer row between pages',
  });
  const { body: second } = await history(owner.token, { currency: 'ves', limit: 2, after: first.nextCursor }).expect(200);
  assert.equal(second.nextCursor, null);
  assert.equal(new Set([...first.records, ...second.records].map(entry => entry._id)).size, 4);
  assert.ok(second.records.every(entry => entry.currency === 'ves'));
  await history(other.token, { currency: 'ves', after: first.nextCursor }).expect(422);
  await history(owner.token, { currency: 'sves', after: first.nextCursor }).expect(422);
  await history(owner.token, { currency: 'NOPE' }).expect(422);
  await history(owner.token, { page: 2, after: first.nextCursor }).expect(422);
});

test('revokes a demo session on sign-out and prevents an expired demo key from minting a new token', async () => {
  const instance = request(createApp({ jwtSecret, demoEnabled: true }));
  const key = randomUUID();
  const open = () => instance.post('/api/auth/demo').set('Idempotency-Key', key);
  const { body: first } = await open().expect(201);
  await instance.post('/api/wallet/session/end').auth(first.token, { type: 'bearer' }).expect(204);
  await instance.get('/api/wallet').auth(first.token, { type: 'bearer' }).expect(401);
  const { body: reissued } = await open().expect(200);
  assert.equal(first.user.id, reissued.user.id);
  await User.collection.updateOne({ _id: new mongoose.Types.ObjectId(first.user.id) },
    { $set: { createdAt: new Date(Date.now() - 8 * 24 * 60 * 60 * 1000) } });
  const response = await open().expect(410);
  assert.equal(response.body.code, 'DEMO_KEY_EXPIRED');
});

test('shares demo throttling across app instances through MongoDB', async () => {
  const peer = () => request(createApp({ jwtSecret, demoEnabled: true, sharedRateLimits: true }));
  const first = peer(), second = peer();
  const key = randomUUID();
  for (let index = 0; index < 10; index++) {
    await (index % 2 ? second : first).post('/api/auth/demo').set('Idempotency-Key', key).expect(index ? 200 : 201);
  }
  await second.post('/api/auth/demo').set('Idempotency-Key', key).expect(429);
});

test('requires the configured invitation for new demo wallets but lets existing wallets re-open', async () => {
  const demoInviteCode = randomBytes(32).toString('hex');
  const instance = request(createApp({ jwtSecret, demoEnabled: true, demoInviteCode }));
  const key = randomUUID();
  const open = () => instance.post('/api/auth/demo').set('Idempotency-Key', key);
  const refused = await open().expect(403);
  assert.equal(refused.body.code, 'DEMO_INVITE_REQUIRED');
  const { body } = await open().set('X-Demo-Invite', demoInviteCode).expect(201);
  assert.equal((await open().expect(200)).body.user.id, body.user.id);
});
