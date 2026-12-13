import assert from 'node:assert/strict';
import { randomBytes, randomUUID } from 'node:crypto';
import { after, before, test } from 'node:test';
import mongoose from 'mongoose';
import jwt from 'jsonwebtoken';
import { MongoMemoryReplSet } from 'mongodb-memory-server';
import request from 'supertest';
import { createApp } from '../src/app.js';
import { connectDatabase, DemoBudget, Ledger, User, Wallet } from '../src/models.js';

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
