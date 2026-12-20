import mongoose from 'mongoose';
import { createApp } from './app.js';
import { reviewerAccount } from './reviewer.js';
import { connectDatabase } from './models.js';
import { seedPayoutOptions } from './payout.js';
import { platformIdentityFromEnv } from './platform-identity.js';
import { stagingPayoutsFromEnv } from './staging-payout.js';
import { createSandboxPayoutInbox } from './payout-inbox.js';

const { MONGO_URI, JWT_SECRET, PAYOUT_ENCRYPTION_KEY, REVIEWER_TOKEN, REVIEWER_CREDENTIALS, DEMO_ENABLED,
  DEMO_DAILY_WALLET_LIMIT = '100', DEMO_INVITE_CODE, PAYOUT_KEY_VERSION = 'v1', PAYOUT_PREVIOUS_KEYS = '{}',
  PORT = '4001', HOST = '127.0.0.1', CLIENT_ORIGIN, TRUST_PROXY_HOPS = '0' } = process.env;
const port = Number(PORT);
const trustProxy = Number(TRUST_PROXY_HOPS);
const demoDailyLimit = Number(DEMO_DAILY_WALLET_LIMIT);
let platformIdentity;
let rewardsIdentity;
let platformReviewer;
let sandboxPayoutInbox;
let stagingPayout;
try {
  ({ platformIdentity, rewardsIdentity, platformReviewer } = platformIdentityFromEnv(process.env));
  if (platformIdentity && DEMO_ENABLED === 'true') throw new Error('Platform identity requires DEMO_ENABLED=false.');
  const { RAZORPAY_TEST_WEBHOOK_SECRET, RAZORPAY_TEST_MERCHANT_ID } = process.env;
  if (RAZORPAY_TEST_WEBHOOK_SECRET !== undefined || RAZORPAY_TEST_MERCHANT_ID !== undefined) {
    if (!platformIdentity) throw new Error('Configure the sandbox payout inbox on the platform staging API.');
    sandboxPayoutInbox = createSandboxPayoutInbox({
      webhookSecret: RAZORPAY_TEST_WEBHOOK_SECRET, merchantId: RAZORPAY_TEST_MERCHANT_ID,
    });
  }

  stagingPayout = stagingPayoutsFromEnv(process.env);
  if (stagingPayout && (DEMO_ENABLED !== 'false' || !platformReviewer || !sandboxPayoutInbox ||
      !process.env.WALLET_PLATFORM_PAYOUT_APPROVER_GROUP)) {
    throw new Error('Test payouts require staging identity, a payout approver group, and a signed webhook.');
  }
} catch (error) {
  console.error('Invalid wallet identity configuration.', error.message);
  process.exit(1);
}

if (!/^[0-9]+$/.test(TRUST_PROXY_HOPS) || !Number.isSafeInteger(trustProxy)) {
  console.error('Set TRUST_PROXY_HOPS to a nonnegative integer.');
  process.exit(1);
}
const databaseUri = stagingPayout ? process.env.STAGING_PAYOUT_MONGO_URI : MONGO_URI;
if (!databaseUri || !Number.isInteger(port) || port < 1 || port > 65535) {
  console.error('Set MONGO_URI and a valid PORT.');
  process.exit(1);
}
if (!platformIdentity && (!JWT_SECRET || JWT_SECRET.length < 32)) {
  console.error('Set a JWT_SECRET of at least 32 characters.');
  process.exit(1);
}
if (!platformIdentity && !/^[a-f\d]{64}$/i.test(PAYOUT_ENCRYPTION_KEY ?? '')) {
  console.error('Set PAYOUT_ENCRYPTION_KEY to a 32-byte key encoded as hex.');
  process.exit(1);
}
if (DEMO_INVITE_CODE && !/^\S{32,256}$/.test(DEMO_INVITE_CODE)) {
  console.error('Use a random demo invitation code of 32–256 non-whitespace characters.');
  process.exit(1);
}
if (!/^[0-9]+$/.test(DEMO_DAILY_WALLET_LIMIT) || !Number.isSafeInteger(demoDailyLimit) || demoDailyLimit < 1) {
  console.error('Set DEMO_DAILY_WALLET_LIMIT to a positive safe integer.');
  process.exit(1);
}

let previousPayoutKeys;
try {
  const raw = JSON.parse(PAYOUT_PREVIOUS_KEYS);
  if (!/^[a-zA-Z0-9_-]{1,32}$/.test(PAYOUT_KEY_VERSION) || PAYOUT_KEY_VERSION === 'legacy' ||
      !raw || typeof raw !== 'object' || Array.isArray(raw) || Object.entries(raw).some(([version, key]) =>
        !/^[a-zA-Z0-9_-]{1,32}$/.test(version) || version === PAYOUT_KEY_VERSION ||
        typeof key !== 'string' || !/^[a-f\d]{64}$/i.test(key))) {
    throw new Error();
  }
  previousPayoutKeys = Object.fromEntries(Object.entries(raw).map(([id, key]) => [id, Buffer.from(key, 'hex')]));
} catch {
  console.error('Use a valid payout key version and a JSON object of previous 32-byte keys.');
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
    const codes = entries.map(([, account]) => reviewerAccount(account).code);
    if (entries.some(([id]) => !/^[a-z][a-z0-9_-]{0,63}$/.test(id)) || new Set(codes).size !== entries.length) {
      throw new Error();
    }
  } else if (REVIEWER_TOKEN && !/^\S{32,256}$/.test(REVIEWER_TOKEN)) {
    throw new Error();
  }
} catch {
  console.error('Configure distinct reviewer codes of 32–256 non-whitespace characters, valid IDs and roles.');
  process.exit(1);
}

try {
  await connectDatabase(databaseUri);
  if (!platformIdentity) await seedPayoutOptions();
  const app = createApp({
    jwtSecret: JWT_SECRET,
    payoutKey: platformIdentity ? undefined : Buffer.from(PAYOUT_ENCRYPTION_KEY, 'hex'),
    payoutKeyVersion: PAYOUT_KEY_VERSION,
    previousPayoutKeys,
    platformIdentity,
    rewardsIdentity,
    platformReviewer,
    sandboxPayoutInbox,
    stagingPayout,
    sharedRateLimits: true,
    reviewerToken: REVIEWER_TOKEN,
    reviewerCredentials,
    demoDailyLimit,
    demoInviteCode: DEMO_INVITE_CODE,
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
