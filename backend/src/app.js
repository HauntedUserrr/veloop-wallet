import express from 'express';
import { createHash, createHmac, randomUUID, timingSafeEqual } from 'node:crypto';
import { ipKeyGenerator, rateLimit } from 'express-rate-limit';
import helmet from 'helmet';
import jwt from 'jsonwebtoken';
import mongoose from 'mongoose';
import { currencies, LoginSession, User, Wallet, Withdrawal, WithdrawalEvent } from './models.js';
import { PayoutError, payoutOptions, retireWithdrawalAttempt, reviewWithdrawal, submitWithdrawal, withdrawalView } from './payout.js';
import { reviewerAccount } from './reviewer.js';
import { MongoRateStore } from './rate-store.js';
import { adjustWallet, creditPlatformReward } from './adjustment.js';
import { enrollPlatformWallet } from './platform-identity.js';
import { createDemoWallet, listTransactions, listWithdrawals, walletSnapshot } from './wallet.js';

const issuer = 'veloop-wallet';
const audience = 'wallet-api';
const reviewerAudience = 'wallet-review';

function errorResponse(res, status, message, code) {
  return res.status(status).json({ error: message, ...(code && { code }) });
}

async function createSession(secret, subject, audience, seconds) {
  const jti = randomUUID();
  await LoginSession.create({ _id: jti, subject, audience, expiresAt: new Date(Date.now() + seconds * 1000) });
  return jwt.sign({}, secret, { subject, audience, issuer, algorithm: 'HS256', jwtid: jti, expiresIn: seconds });
}

function activeSession(claims, audience) {
  return typeof claims.jti === 'string' && Number.isSafeInteger(claims.exp) && LoginSession.exists({
    _id: claims.jti, subject: claims.sub, audience, expiresAt: { $gt: new Date() },
  });
}

function readInteger(value, fallback, max) {
  if (value === undefined) return fallback;
  if (typeof value !== 'string' || !/^\d+$/.test(value)) return null;
  const number = Number(value);
  return number >= 1 && number <= max ? number : null;
}

function bearer(req, limit = 2048) {
  const token = req.get('Authorization')?.match(/^Bearer ([^\s]+)$/i)?.[1];
  if (token && token.length <= limit) return token;
}

function pageQuery(req, extra = []) {
  const page = readInteger(req.query.page, 1, 500);
  const limit = readInteger(req.query.limit, 20, 50);
  if (!page || !limit || Object.keys(req.query).some(key => !['page', 'limit', ...extra].includes(key))) return null;
  return { page, limit };
}

function historyQuery(req) {
  const page = pageQuery(req, ['after', 'currency']);
  const { after, currency } = req.query;
  if (!page || (currency !== undefined && !currencies.includes(currency)) ||
      (after !== undefined && (req.query.page !== undefined || !mongoose.isObjectIdOrHexString(after)))) return null;
  return { ...page, after, currency };
}

function reviewerCanAccessWallet(req, id) {
  return !req.reviewerWalletIds || req.reviewerWalletIds.includes(id.toLowerCase());
}

function reviewerWithdrawalScope(req) {
  return req.reviewerWalletIds ? { userId: { $in: req.reviewerWalletIds } } : {};
}

function requirePermission(permission) {
  return (req, res, next) => req.reviewerPermissions.includes(permission)
    ? next() : errorResponse(res, 403, 'This reviewer role cannot perform that action.', 'REVIEWER_PERMISSION_DENIED');
}

export function createApp({ jwtSecret, payoutKey, payoutKeyVersion = 'v1', previousPayoutKeys = {},
  reviewerToken, reviewerCredentials, demoEnabled = false, demoDailyLimit = 100, demoInviteCode,
  platformIdentity, rewardsIdentity, platformReviewer, sandboxPayoutInbox, stagingPayout, sharedRateLimits = false, clientOrigin, trustProxy = 0 }) {
  if (demoEnabled && platformIdentity) throw new Error('Use separate API instances for demo and platform identity.');
  if (rewardsIdentity && !platformIdentity) throw new Error('Rewards require platform identity.');
  if (platformReviewer && !platformIdentity) throw new Error('Platform reviewers require platform identity.');
  if (sandboxPayoutInbox && !platformIdentity) throw new Error('The sandbox payout inbox requires platform identity.');
  if (stagingPayout && (!platformIdentity || !platformReviewer)) throw new Error('Sandbox payouts require platform member and reviewer identity.');
  const app = express();
  const storeFor = prefix => sharedRateLimits ? new MongoRateStore(prefix) : undefined;
  const keys = { current: payoutKey, version: payoutKeyVersion, previous: previousPayoutKeys };
  const inviteDigest = demoInviteCode && createHash('sha256').update(demoInviteCode).digest();
  app.disable('x-powered-by');
  if (trustProxy) app.set('trust proxy', trustProxy);
  app.use(helmet());
  app.use('/api', (req, res, next) => {
    res.set('Cache-Control', 'no-store');
    const origin = req.get('Origin');
    res.vary('Origin');
    if (clientOrigin && origin === clientOrigin) {
      res.set('Access-Control-Allow-Origin', origin);
      if (req.method === 'OPTIONS') {
        res.set('Access-Control-Allow-Methods', 'GET, POST, PATCH, OPTIONS');
        res.set('Access-Control-Allow-Headers', 'Authorization, Content-Type, Idempotency-Key, X-Demo-Invite');
        return res.sendStatus(204);
      }
    }
    next();
  });

  app.get('/api/health', (_req, res) => {
    if (mongoose.connection.readyState !== 1) return errorResponse(res, 503, 'Database unavailable.');
    res.json({ status: 'ready' });
  });

  if (sandboxPayoutInbox) {
    app.post('/api/platform/payouts/razorpay-test/webhook',
      express.raw({ type: 'application/json', limit: '64kb', inflate: false }), async (req, res) => {
        await sandboxPayoutInbox({
          rawBody: req.body, signature: req.get('X-Razorpay-Signature'), eventId: req.get('X-Razorpay-Event-Id'),
        });
        res.sendStatus(204);
      });
  }

  const demoLimit = rateLimit({
    store: storeFor('demo'), limit: 10, windowMs: 15 * 60_000, standardHeaders: 'draft-8', legacyHeaders: false,
    handler: (_req, res) => errorResponse(res, 429, 'Too many demo requests. Try again later.'),
  });

  app.post('/api/auth/demo', demoLimit, async (req, res) => {
    if (!demoEnabled) return errorResponse(res, 404, 'Demo sign-in is disabled.');
    const demoKey = req.get('Idempotency-Key');
    if (!/^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/i.test(demoKey ?? '')) {
      return errorResponse(res, 422, 'Supply a random UUID v4 in the Idempotency-Key header.');
    }
    const demoKeyHash = createHash('sha256').update(demoKey.toLowerCase()).digest('hex');
    const suppliedInvite = req.get('X-Demo-Invite') ?? '';
    const mayCreate = !inviteDigest || timingSafeEqual(inviteDigest, createHash('sha256').update(suppliedInvite).digest());
    const { user, created } = await createDemoWallet(demoKeyHash, demoDailyLimit, mayCreate);
    const token = await createSession(jwtSecret, user.id, audience, 2 * 60 * 60);
    res.status(created ? 201 : 200).json({ token, user });
  });

  if (platformIdentity) {
    const enrollLimit = rateLimit({
      store: storeFor('platform-enroll'), limit: 20, windowMs: 60_000, standardHeaders: 'draft-8', legacyHeaders: false,
      handler: (_req, res) => errorResponse(res, 429, 'Too many enrollment attempts. Try again later.'),
    });
    app.post('/api/auth/platform', enrollLimit, async (req, res) => {
      const identity = await platformIdentity(bearer(req, 8192));
      const { id, created } = await enrollPlatformWallet(identity);
      res.status(created ? 201 : 200).json({ user: { id }, ...(id === stagingPayout?.walletId && { stagingWithdrawals: true }) });
    });
  }

  if (rewardsIdentity) {
    const rewardLimit = rateLimit({
      store: storeFor('platform-rewards'), limit: 120, windowMs: 60_000, standardHeaders: 'draft-8', legacyHeaders: false,
      handler: (_req, res) => errorResponse(res, 429, 'Too many reward events. Try again later.'),
    });
    app.post('/api/platform/rewards', rewardLimit, express.json({ limit: '4kb', inflate: false }), async (req, res) => {
      const actor = await rewardsIdentity(bearer(req, 8192));
      const { entry, replayed } = await creditPlatformReward(req.body, actor);
      res.status(replayed ? 200 : 201).json({ ledgerId: String(entry._id), replayed });
    });
  }

  if (platformReviewer) {
    const reviewLimit = rateLimit({
      store: storeFor('platform-review'), limit: 120, windowMs: 60_000, standardHeaders: 'draft-8', legacyHeaders: false,
    });
    app.get('/api/platform/review/session', reviewLimit, async (req, res) => {
      const { walletIds, canApprovePayouts } = await platformReviewer(bearer(req, 8192));
      const wallets = await User.find({
        _id: { $in: walletIds }, demo: false, platformIdentity: { $type: 'string' },
      }).select('_id').lean();
      const assigned = wallets.map(wallet => String(wallet._id));
      res.json({ walletIds: assigned,
        ...(canApprovePayouts && assigned.includes(stagingPayout?.walletId) && { payoutWalletId: stagingPayout.walletId }),
      });
    });
    const walletPath = '/api/platform/review/wallets/:walletId';
    app.use(walletPath, reviewLimit, async (req, res, next) => {
      const reviewer = await platformReviewer(bearer(req, 8192));
      const { walletIds } = reviewer;
      const { walletId } = req.params;
      if (!walletIds.includes(walletId.toLowerCase()) ||
          !await User.exists({ _id: walletId, demo: false, platformIdentity: { $type: 'string' } })) {
        return errorResponse(res, 404, 'Platform wallet not found.');
      }
      req.platformReviewer = reviewer;
      next();
    });
    app.get(walletPath + '/snapshot', async (req, res) => {
      const query = historyQuery(req);
      if (!query) return errorResponse(res, 422, 'Provide valid pagination and an optional currency.');
      const snapshot = await walletSnapshot(req.params.walletId, query.page, query.limit, query);
      if (req.params.walletId.toLowerCase() === stagingPayout?.walletId && req.platformReviewer.canApprovePayouts) {
        snapshot.stagingDispatch = await stagingPayout.reviewStates(snapshot.withdrawals.records.map(item => item.id));
      }
      res.json(snapshot);
    });
    if (stagingPayout) app.post(walletPath + '/withdrawals/:id/decision',
      express.json({ limit: '4kb', inflate: false }), async (req, res) => {
        const { walletId, id } = req.params;
        const { subject, canApprovePayouts } = req.platformReviewer;
        if (walletId.toLowerCase() !== stagingPayout.walletId || !canApprovePayouts ||
            await User.exists({ _id: walletId, platformIdentity: subject })) {
          return errorResponse(res, 403, 'Payout approver permission is required.');
        }
        const { action, reason } = req.body ?? {};
        if (!req.body || Array.isArray(req.body) || Object.keys(req.body).some(key => !['action', 'reason'].includes(key)) ||
            !['approve', 'reject', 'reconcile'].includes(action) ||
            (action === 'reject' ? typeof reason !== 'string' || !reason.trim() || reason.length > 200 : reason !== undefined)) {
          return errorResponse(res, 422, 'Provide a valid payout action and a reason for rejection.');
        }
        if (action === 'reject') {
          return res.json({ withdrawal: await stagingPayout.reject(id, subject, reason.trim()) });
        }
        if (action === 'approve') {
          await stagingPayout.authorize(id, subject);
          return res.json(await stagingPayout.dispatch(id));
        }
        res.json(await stagingPayout.reconcile(id));
      });
    app.get(walletPath + '/withdrawals/:id/events', async (req, res) => {
      const { id, walletId } = req.params;
      const query = pageQuery(req);
      if (!query) return errorResponse(res, 422, 'Use page 1–500 and limit 1–50.');
      if (!mongoose.isObjectIdOrHexString(id) || !await Withdrawal.exists({ _id: id, userId: walletId })) {
        return errorResponse(res, 404, 'Withdrawal not found.');
      }
      res.json(await withdrawalAudit(id, query));
    });
  }

  app.use(['/api/wallet', '/api/payout', '/api/withdrawals'], async (req, res, next) => {
    if (platformIdentity) {
      const identity = await platformIdentity(bearer(req, 8192));
      const user = await User.findOne({ platformIdentity: identity, demo: false }).select('_id').lean();
      if (!user) return errorResponse(res, 404, 'Open your platform wallet first.', 'PLATFORM_WALLET_NOT_ENROLLED');
      const allowed = String(user._id) === stagingPayout?.walletId;
      const base = req.baseUrl.toLowerCase();
      const path = req.path.toLowerCase();
      const read = ['GET', 'HEAD'].includes(req.method);
      const stagingOperation = allowed && (read && base === '/api/payout' && path === '/options' ||
        req.method === 'POST' && base === '/api/withdrawals' &&
        (['/', '/attempt/retire'].includes(path) || /^\/[a-f\d]{24}\/cancel$/.test(path)));
      if (!stagingOperation && (!read || base === '/api/payout')) {
        return errorResponse(res, 403, 'This wallet operation is unavailable in platform mode.', 'PLATFORM_OPERATION_UNAVAILABLE');
      }
      req.userId = String(user._id);
      return next();
    }
    const token = bearer(req);
    let claims;
    try {
      claims = jwt.verify(token, jwtSecret, { algorithms: ['HS256'], issuer, audience, maxAge: '2h' });
    } catch {
      return errorResponse(res, 401, 'Sign in to continue.');
    }
    const userId = claims.sub;
    if (!demoEnabled || !mongoose.isObjectIdOrHexString(userId) || !await activeSession(claims, audience) ||
        !await User.exists({ _id: userId, demo: true })) {
      return errorResponse(res, 401, 'Sign in to continue.');
    }
    req.userId = userId;
    req.sessionId = claims.jti;
    next();
  });

  app.post('/api/wallet/session/end', async (req, res) => {
    await LoginSession.deleteOne({ _id: req.sessionId });
    res.sendStatus(204);
  });

  app.get('/api/wallet', async (req, res) => {
    if (Object.keys(req.query).length) return errorResponse(res, 400, 'This endpoint takes no query parameters.');
    const wallet = await Wallet.findById(req.userId).select('balances updatedAt -_id').lean();
    if (!wallet) return errorResponse(res, 404, 'Wallet not found.');
    res.json({ wallet });
  });

  app.get('/api/wallet/transactions', async (req, res) => {
    const query = historyQuery(req);
    if (!query) return errorResponse(res, 422, 'Provide valid pagination and an optional currency.');
    res.json(await listTransactions(req.userId, query.page, query.limit, null, query));
  });

  app.get('/api/wallet/snapshot', async (req, res) => {
    const query = historyQuery(req);
    if (!query) return errorResponse(res, 422, 'Provide valid pagination and an optional currency.');
    res.json(await walletSnapshot(req.userId, query.page, query.limit, query));
  });

  app.get('/api/payout/options', async (_req, res) => {
    res.json({ options: platformIdentity ? [stagingPayout.option] : await payoutOptions() });
  });

  const withdrawalLimit = rateLimit({
    store: storeFor('withdrawals'), limit: 12, windowMs: 60_000, keyGenerator: req => req.userId,
    standardHeaders: 'draft-8', legacyHeaders: false,
    handler: (_req, res) => errorResponse(res, 429, 'Too many withdrawal requests. Try again later.'),
  });

  app.post('/api/withdrawals', withdrawalLimit, express.json({ limit: '4kb', inflate: false }), async (req, res) => {
    const key = req.get('Idempotency-Key');
    const result = platformIdentity ? await stagingPayout.request(req.body, key)
      : await submitWithdrawal(req.userId, req.body, key, keys);
    res.status(result.replayed ? 200 : 201).json(result);
  });

  app.get('/api/withdrawals', async (req, res) => {
    const page = readInteger(req.query.page, 1, 500);
    const limit = readInteger(req.query.limit, 20, 50);
    if (!page || !limit || Object.keys(req.query).some(key => key !== 'page' && key !== 'limit')) {
      return errorResponse(res, 422, 'Use page 1–500 and limit 1–50.');
    }
    res.json(await listWithdrawals({ userId: req.userId }, page, limit));
  });

  app.get('/api/withdrawals/attempt', async (req, res) => {
    const idempotencyKey = req.get('Idempotency-Key');
    if (!idempotencyKey || !/^[a-zA-Z0-9_-]{16,128}$/.test(idempotencyKey)) {
      return errorResponse(res, 422, 'Provide a valid Idempotency-Key.');
    }
    const withdrawal = await Withdrawal.findOne({ userId: req.userId, idempotencyKey }).lean();
    if (!withdrawal) return errorResponse(res, 404, 'Withdrawal not found.');
    res.json({ withdrawal: withdrawalView(withdrawal) });
  });

  app.post('/api/withdrawals/attempt/retire', withdrawalLimit, async (req, res) => {
    const key = req.get('Idempotency-Key');
    if (!key || !/^[a-zA-Z0-9_-]{16,128}$/.test(key)) return errorResponse(res, 422, 'Provide a valid Idempotency-Key.');
    res.json(await retireWithdrawalAttempt(req.userId, key));
  });

  app.post('/api/withdrawals/:id/cancel', withdrawalLimit, async (req, res) => {
    if (!mongoose.isObjectIdOrHexString(req.params.id)) return errorResponse(res, 404, 'Withdrawal not found.');
    const decision = { status: 'CANCELLED', reason: 'Cancelled by the wallet owner before processing' };
    res.json({ withdrawal: platformIdentity ? await stagingPayout.cancel(req.params.id)
      : await reviewWithdrawal(req.params.id, decision, req.userId, req.userId) });
  });

  app.get('/api/withdrawals/:id', async (req, res) => {
    if (!mongoose.isObjectIdOrHexString(req.params.id)) return errorResponse(res, 404, 'Withdrawal not found.');
    const withdrawal = await Withdrawal.findOne({ _id: req.params.id, userId: req.userId }).lean();
    if (!withdrawal) return errorResponse(res, 404, 'Withdrawal not found.');
    res.json({ withdrawal: withdrawalView(withdrawal) });
  });

  const json = express.json({ limit: '4kb', inflate: false });
  const simulatedOnly = (_req, res, next) => demoEnabled ? next()
    : errorResponse(res, 403, 'Simulated balance mutations are disabled.');
  const configuredReviewers = platformIdentity ? {}
    : reviewerCredentials ?? (demoEnabled && reviewerToken ? { 'review-service': reviewerToken } : {});
  const reviewers = new Map(Object.entries(configuredReviewers).map(([id, value]) => {
    const { code, permissions, walletIds } = reviewerAccount(value);
    return [id, {
      permissions, walletIds,
      digest: createHash('sha256').update(code).digest(),
      sessionKey: createHmac('sha256', jwtSecret).update(JSON.stringify([reviewerAudience, id, code])).digest(),
    }];
  }));
  const reviewLimit = rateLimit({
    store: storeFor('reviewer-requests'), limit: 120, windowMs: 60_000, standardHeaders: 'draft-8', legacyHeaders: false,
    keyGenerator: req => ipKeyGenerator(req.ip ?? req.socket.remoteAddress ?? ''),
    handler: (_req, res) => errorResponse(res, 429, 'Too many reviewer requests. Try again shortly.'),
  });
  const loginLimit = rateLimit({
    store: storeFor('reviewer-exchange'), limit: 8, windowMs: 15 * 60_000, standardHeaders: 'draft-8', legacyHeaders: false,
    keyGenerator: req => ipKeyGenerator(req.ip ?? req.socket.remoteAddress ?? ''),
    skipSuccessfulRequests: !sharedRateLimits,
    handler: (_req, res) => errorResponse(res, 429, 'Too many sign-in attempts. Try again later.'),
  });
  app.post('/api/admin/session', loginLimit, async (req, res) => {
    if (!reviewers.size) return errorResponse(res, 404, 'Endpoint not found.');
    const digest = createHash('sha256').update(bearer(req) ?? '').digest();
    const reviewer = [...reviewers].find(([, account]) => timingSafeEqual(digest, account.digest));
    if (!reviewer) return errorResponse(res, 403, 'Reviewer access required.');
    const [id, account] = reviewer;
    const token = await createSession(account.sessionKey, id, reviewerAudience, 20 * 60);
    res.json({ token, permissions: account.permissions });
  });
  app.use('/api/admin', reviewLimit, async (req, res, next) => {
    if (!reviewers.size) return errorResponse(res, 404, 'Endpoint not found.');
    const token = bearer(req);
    const id = jwt.decode(token)?.sub;
    const account = reviewers.get(id);
    if (!account) return errorResponse(res, 403, 'Sign in as a reviewer to continue.', 'REVIEWER_SESSION_INVALID');
    let claims;
    try {
      claims = jwt.verify(token, account.sessionKey, {
        algorithms: ['HS256'], issuer, audience: reviewerAudience, subject: id, maxAge: '20m',
      });
    } catch {
      return errorResponse(res, 403, 'Sign in as a reviewer to continue.', 'REVIEWER_SESSION_INVALID');
    }
    if (!await activeSession(claims, reviewerAudience)) return errorResponse(res, 403, 'Sign in as a reviewer to continue.', 'REVIEWER_SESSION_INVALID');
    req.sessionId = claims.jti;
    req.reviewerId = id;
    req.reviewerPermissions = account.permissions;
    req.reviewerWalletIds = account.walletIds;
    next();
  });

  app.post('/api/admin/session/end', async (req, res) => {
    await LoginSession.deleteOne({ _id: req.sessionId });
    res.sendStatus(204);
  });

  app.get('/api/admin/withdrawals', requirePermission('read'), async (req, res) => {
    const query = pageQuery(req, ['status']);
    const { status } = req.query;
    if (!query || (status !== undefined && !['PENDING', 'PROCESSING', 'APPROVED', 'REJECTED', 'CANCELLED'].includes(status))) {
      return errorResponse(res, 422, 'Provide a valid status and pagination.');
    }
    res.json(await listWithdrawals({ ...reviewerWithdrawalScope(req), ...(status && { status }) },
      query.page, query.limit, null, true));
  });

  app.get('/api/admin/transactions', requirePermission('read'), async (req, res) => {
    const query = pageQuery(req, ['userId']);
    const { userId } = req.query;
    if (!query || (userId !== undefined && (typeof userId !== 'string' || !mongoose.isObjectIdOrHexString(userId)))) {
      return errorResponse(res, 422, 'Provide a valid wallet ID and pagination.');
    }
    if (userId && !reviewerCanAccessWallet(req, userId)) return errorResponse(res, 404, 'Wallet not found.');
    const scope = userId ?? reviewerWithdrawalScope(req).userId;
    res.json(await listTransactions(scope, query.page, query.limit, null, { includeAudit: true }));
  });

  app.post('/api/admin/wallet/:userId/adjustments', requirePermission('adjust'), simulatedOnly, json, async (req, res) => {
    if (!mongoose.isObjectIdOrHexString(req.params.userId) || !reviewerCanAccessWallet(req, req.params.userId) ||
        !await User.exists({ _id: req.params.userId, demo: true })) return errorResponse(res, 404, 'Wallet not found.');
    const result = await adjustWallet(req.params.userId, req.body, req.reviewerId);
    res.status(result.replayed ? 200 : 201).json(result);
  });

  app.patch('/api/admin/withdrawals/:id', requirePermission('review'), simulatedOnly, json, async (req, res) => {
    if (!mongoose.isObjectIdOrHexString(req.params.id)) return errorResponse(res, 404, 'Withdrawal not found.');
    if (req.reviewerWalletIds && !await Withdrawal.exists({ _id: req.params.id, ...reviewerWithdrawalScope(req) })) {
      return errorResponse(res, 404, 'Withdrawal not found.');
    }
    res.json({ withdrawal: await reviewWithdrawal(req.params.id, req.body, req.reviewerId) });
  });

  app.get('/api/admin/withdrawals/:id/events', requirePermission('audit'), async (req, res) => {
    const query = pageQuery(req);
    const { id } = req.params;
    if (!query) return errorResponse(res, 422, 'Use page 1–500 and limit 1–50.');
    if (!mongoose.isObjectIdOrHexString(id) || !await Withdrawal.exists({ _id: id, ...reviewerWithdrawalScope(req) })) {
      return errorResponse(res, 404, 'Withdrawal not found.');
    }
    res.json(await withdrawalAudit(id, query));
  });

  app.use((_req, res) => errorResponse(res, 404, 'Endpoint not found.'));
  app.use((error, _req, res, _next) => {
    if (error instanceof PayoutError) {
      return res.status(error.status).json({ code: error.code, error: error.message });
    }
    if (['entity.parse.failed', 'entity.too.large', 'encoding.unsupported', 'charset.unsupported'].includes(error.type)) {
      return errorResponse(res, error.status, 'Send a valid JSON request.');
    }
    console.error('API request failed', error.name, error.code);
    return errorResponse(res, 500, 'Wallet request failed.');
  });
  return app;
}

async function withdrawalAudit(id, { page, limit }) {
  const events = await WithdrawalEvent.find({ withdrawalId: id }).sort({ createdAt: 1, _id: 1 })
    .skip((page - 1) * limit).limit(limit + 1).lean();
  return { records: events.slice(0, limit), page, limit, hasMore: events.length > limit };
}
