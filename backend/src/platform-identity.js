import { createHash } from 'node:crypto';
import { createRemoteJWKSet, errors, jwtVerify } from 'jose';
import mongoose from 'mongoose';
import { currencies, User, Wallet } from './models.js';
import { PayoutError } from './payout.js';

function httpsUrl(value) {
  const url = new URL(value);
  if (url.protocol !== 'https:' || url.username || url.password || url.hash) {
    throw new Error('Wallet identity endpoints must use HTTPS.');
  }
  return url;
}

export function platformIdentityFromEnv(env) {
  const issuer = env.WALLET_IDENTITY_ISSUER;
  const jwksUrl = env.WALLET_IDENTITY_JWKS_URL;
  const audience = env.WALLET_IDENTITY_AUDIENCE;
  const clientId = env.WALLET_IDENTITY_CLIENT_ID;
  const rewardsClientId = env.WALLET_REWARDS_CLIENT_ID;
  const reviewerGroup = env.WALLET_PLATFORM_REVIEWER_GROUP;
  const payoutApproverGroup = env.WALLET_PLATFORM_PAYOUT_APPROVER_GROUP;
  if (![issuer, jwksUrl, audience, clientId, rewardsClientId, reviewerGroup, payoutApproverGroup].some(value => value !== undefined)) return {};
  if (![issuer, jwksUrl, audience, clientId].every(value => typeof value === 'string' && value.trim() === value && value)) {
    throw new Error('Configure all four wallet identity settings.');
  }
  if (audience === clientId) throw new Error('The API audience must be distinct from the client ID.');
  if (rewardsClientId !== undefined && (!rewardsClientId.trim() || rewardsClientId.trim() !== rewardsClientId ||
      [clientId, audience].includes(rewardsClientId))) {
    throw new Error('Use a distinct client ID for the trusted rewards service.');
  }
  httpsUrl(issuer);
  if (reviewerGroup !== undefined && (!reviewerGroup || reviewerGroup.trim() !== reviewerGroup)) {
    throw new Error('Use an exact platform reviewer group identifier.');
  }
  if (payoutApproverGroup !== undefined && (!reviewerGroup || !payoutApproverGroup ||
      payoutApproverGroup.trim() !== payoutApproverGroup || payoutApproverGroup === reviewerGroup)) {
    throw new Error('Use a distinct platform payout approver group.');
  }
  const keys = createRemoteJWKSet(httpsUrl(jwksUrl), { timeoutDuration: 5000 });
  return {
    platformIdentity: createPlatformIdentityVerifier({ issuer, audience, clientId, keys }),
    rewardsIdentity: rewardsClientId && createPlatformIdentityVerifier({
      issuer, audience, clientId: rewardsClientId, keys, scope: 'wallet:rewards:write',
    }),
    platformReviewer: reviewerGroup && createPlatformReviewerVerifier({ issuer, audience, clientId, keys, reviewerGroup, payoutApproverGroup }),
  };
}

export function createPlatformIdentityVerifier({ issuer, audience, clientId, keys, scope = 'wallet:read',
  identity = subject => subject }) {
  return async token => {
    if (!token) throw new PayoutError(401, 'PLATFORM_SIGN_IN_REQUIRED', 'Sign in with your platform account.');
    let result;
    try {
      result = await jwtVerify(token, keys, {
        issuer, audience, algorithms: ['RS256'],
        requiredClaims: ['sub', 'exp', 'iat', 'jti', 'client_id'],
        maxTokenAge: '15 minutes', clockTolerance: 5,
      });
    } catch (error) {
      if (!(error instanceof errors.JOSEError) || error instanceof errors.JWKSTimeout) {
        throw new PayoutError(503, 'PLATFORM_IDENTITY_UNAVAILABLE', 'Platform sign-in is temporarily unavailable.');
      }
      throw new PayoutError(401, 'PLATFORM_SIGN_IN_REQUIRED', 'Sign in with your platform account.');
    }
    const { protectedHeader, payload } = result;
    const type = typeof protectedHeader.typ === 'string' ? protectedHeader.typ.toLowerCase() : '';
    if (!['at+jwt', 'application/at+jwt'].includes(type) ||
        typeof payload.sub !== 'string' || !payload.sub.trim() || payload.sub.length > 255 ||
        typeof payload.jti !== 'string' || !payload.jti ||
        payload.client_id !== clientId || !Number.isSafeInteger(payload.iat) || !Number.isSafeInteger(payload.exp) ||
        payload.exp <= payload.iat || payload.exp - payload.iat > 15 * 60) {
      throw new PayoutError(401, 'PLATFORM_SIGN_IN_REQUIRED', 'Sign in with your platform account.');
    }
    if (typeof payload.scope !== 'string' || !payload.scope.split(' ').includes(scope)) {
      throw new PayoutError(403, 'PLATFORM_WALLET_PERMISSION_REQUIRED', 'This account is not authorized to access the wallet.');
    }
    const subject = createHash('sha256').update(JSON.stringify([issuer, payload.sub])).digest('hex');
    return identity(subject, payload);
  };
}

export function createPlatformReviewerVerifier({ reviewerGroup, payoutApproverGroup, ...settings }) {
  return createPlatformIdentityVerifier({
    ...settings, scope: 'wallet:review',
    identity(subject, claims) {
      const groups = claims.groups;
      const walletIds = claims.wallet_ids;
      if (!Array.isArray(groups) || !groups.includes(reviewerGroup) ||
          !Array.isArray(walletIds) || walletIds.length === 0 || walletIds.length > 100 ||
          !walletIds.every(id => typeof id === 'string' && /^[a-f\d]{24}$/i.test(id))) {
        throw new PayoutError(403, 'PLATFORM_REVIEW_PERMISSION_REQUIRED', 'An authorized reviewer and wallet assignment are required.');
      }
      return { subject, walletIds: walletIds.map(id => id.toLowerCase()),
        canApprovePayouts: Boolean(payoutApproverGroup && groups.includes(payoutApproverGroup)) };
    },
  });
}

export async function enrollPlatformWallet(platformIdentity) {
  try {
    return await mongoose.connection.transaction(async session => {
      const existing = await User.findOne({ platformIdentity, demo: false }).select('_id').session(session).lean();
      if (existing) return { id: String(existing._id), created: false };
      const [user] = await User.create([{ name: 'Rewards member', demo: false, platformIdentity }], { session });
      await Wallet.create([{ _id: user._id, balances: Object.fromEntries(currencies.map(currency => [currency, 0])) }], { session });
      return { id: String(user._id), created: true };
    }, { writeConcern: { w: 'majority' } });
  } catch (error) {
    if (error.code !== 11000 || !error.keyPattern?.platformIdentity) throw error;
    const existing = await User.findOne({ platformIdentity, demo: false }).select('_id').lean();
    if (!existing) throw error;
    return { id: String(existing._id), created: false };
  }
}
