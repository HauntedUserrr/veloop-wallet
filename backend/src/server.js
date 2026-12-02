import mongoose from 'mongoose';
import { createApp } from './app.js';
import { connectDatabase } from './models.js';
import { seedPayoutOptions } from './payout.js';

const { MONGO_URI, JWT_SECRET, PAYOUT_ENCRYPTION_KEY, REVIEWER_TOKEN, REVIEWER_CREDENTIALS, DEMO_ENABLED,
  DEMO_DAILY_WALLET_LIMIT = '100',
  PORT = '4001', HOST = '127.0.0.1', CLIENT_ORIGIN, TRUST_PROXY_HOPS = '0' } = process.env;
const port = Number(PORT);
const trustProxy = Number(TRUST_PROXY_HOPS);
const demoDailyLimit = Number(DEMO_DAILY_WALLET_LIMIT);
if (!/^[0-9]+$/.test(TRUST_PROXY_HOPS) || !Number.isSafeInteger(trustProxy)) {
  console.error('Set TRUST_PROXY_HOPS to a nonnegative integer.');
  process.exit(1);
}
if (!MONGO_URI || !JWT_SECRET || JWT_SECRET.length < 32 || !Number.isInteger(port) || port < 1 || port > 65535) {
  console.error('Set MONGO_URI, a JWT_SECRET of at least 32 characters, and a valid PORT.');
  process.exit(1);
}
if (!/^[a-f\d]{64}$/i.test(PAYOUT_ENCRYPTION_KEY ?? '')) {
  console.error('Set PAYOUT_ENCRYPTION_KEY to a 32-byte key encoded as hex.');
  process.exit(1);
}
if (!/^[0-9]+$/.test(DEMO_DAILY_WALLET_LIMIT) || !Number.isSafeInteger(demoDailyLimit) || demoDailyLimit < 1) {
  console.error('Set DEMO_DAILY_WALLET_LIMIT to a positive safe integer.');
  process.exit(1);
}

let reviewerCredentials;
try {
  if (REVIEWER_CREDENTIALS) {
    reviewerCredentials = JSON.parse(REVIEWER_CREDENTIALS);
    if (!reviewerCredentials || typeof reviewerCredentials !== 'object' || Array.isArray(reviewerCredentials)) {
      throw new Error();
    }
    const entries = Object.entries(reviewerCredentials);
    if (entries.some(([id, code]) => !/^[a-z][a-z0-9_-]{0,63}$/.test(id) ||
      typeof code !== 'string' || !/^\S{32,256}$/.test(code)) ||
      new Set(entries.map(([, code]) => code)).size !== entries.length) {
      throw new Error();
    }
  } else if (REVIEWER_TOKEN && !/^\S{32,256}$/.test(REVIEWER_TOKEN)) {
    throw new Error();
  }
} catch {
  console.error('Configure distinct reviewer codes of 32–256 non-whitespace characters and valid reviewer IDs.');
  process.exit(1);
}

try {
  await connectDatabase(MONGO_URI);
  await seedPayoutOptions();
  const app = createApp({
    jwtSecret: JWT_SECRET,
    payoutKey: Buffer.from(PAYOUT_ENCRYPTION_KEY, 'hex'),
    reviewerToken: REVIEWER_TOKEN,
    reviewerCredentials,
    demoDailyLimit,
    demoEnabled: DEMO_ENABLED === 'true',
    clientOrigin: CLIENT_ORIGIN,
    trustProxy,
  });
  const server = app.listen(port, HOST, () => console.log(`Wallet API listening on ${HOST}:${port}`));
  for (const signal of ['SIGINT', 'SIGTERM']) {
    process.once(signal, () => server.close(async () => {
      await mongoose.disconnect();
      process.exit(0);
    }));
  }
} catch (error) {
  console.error('Could not start wallet API:', error.name, error.code);
  await mongoose.disconnect();
  process.exitCode = 1;
}
