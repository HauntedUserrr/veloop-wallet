import assert from 'node:assert/strict';
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import express from 'express';
import { generateKeyPair, SignJWT } from 'jose';
import mongoose from 'mongoose';
import { MongoMemoryReplSet } from 'mongodb-memory-server';
import { chromium } from 'playwright';
import { createServer } from 'vite';
import { createApp } from '../backend/src/app.js';
import { creditPlatformReward } from '../backend/src/adjustment.js';
import { reconcileWallet } from '../backend/src/ledger-reconciliation.js';
import { razorpayTestPayouts } from '../backend/src/razorpay-sandbox.js';
import { stagingPayouts } from '../backend/src/staging-payout.js';
import { connectDatabase, Ledger, Wallet, Withdrawal } from '../backend/src/models.js';
import { createPlatformIdentityVerifier, createPlatformReviewerVerifier, enrollPlatformWallet } from '../backend/src/platform-identity.js';

const issuer = 'https://identity.example.test';
const clientId = 'wallet-staging';
const audience = 'https://wallet-api.example.test';
process.env.VITE_WALLET_IDENTITY_ISSUER = issuer;
process.env.VITE_WALLET_IDENTITY_CLIENT_ID = clientId;
process.env.VITE_WALLET_IDENTITY_RESOURCE = audience;
process.env.VITE_WALLET_PLATFORM_REVIEW = 'true';
process.env.VITE_API_URL = '';

let mongo, vite, server, browser;
try {
  const { privateKey, publicKey } = await generateKeyPair('RS256');
  mongo = await MongoMemoryReplSet.create({ binary: { version: '8.0.12' }, replSet: { count: 1 } });
  await connectDatabase(mongo.getUri('platform_browser'));
  const knownWallet = await enrollPlatformWallet(createHash('sha256')
    .update(JSON.stringify([issuer, 'review-wallet-fixture'])).digest('hex'));
  const reviewerGroup = 'approved-reviewers';
  const payoutApproverGroup = 'payout-approvers';
  let providerStatus = 'processing';
  let payoutPosts = 0;
  let providerPayout;
  const upiId = 'staging@sample';
  const fundAccountId = 'fa_browser';
  const adapter = razorpayTestPayouts({
    keyId: 'rzp_test_fixture', keySecret: 'fixture', accountNumber: '12345678',
    fetchImpl: async (url, request) => {
      if (url.endsWith('/fund_accounts/' + fundAccountId)) {
        return Response.json({ id: fundAccountId, account_type: 'vpa', active: true, vpa: { address: upiId } });
      }
      if (request.method === 'POST') {
        payoutPosts++;
        const body = JSON.parse(request.body);
        assert.equal(body.mode, 'UPI');
        assert.equal(body.amount, 1000);
        assert.equal(body.fund_account_id, fundAccountId);
        assert.equal(request.headers['X-Payout-Idempotency'], body.reference_id);
        providerPayout = { id: 'pout_' + body.reference_id, ...body };
      }
      return Response.json({ ...providerPayout, status: providerStatus });
    },
  });
  const stagingPayout = stagingPayouts({
    adapter, accountScope: 'a'.repeat(64), walletId: knownWallet.id, fundAccountId,
    currency: 'ves', cost: 40, amountPaise: 1000, operator: 'fixture-operator',
    keys: { current: randomBytes(32), version: 'sandbox-v1', previous: {} },
  });
  await creditPlatformReward({ walletId: knownWallet.id, eventId: randomUUID(), amount: 500, currency: 'ves' }, 'fixture-rewards');
  const app = express();
  const walletApi = createApp({
    platformIdentity: createPlatformIdentityVerifier({ issuer, clientId, audience, keys: publicKey }),
    platformReviewer: createPlatformReviewerVerifier({ issuer, clientId, audience, keys: publicKey, reviewerGroup, payoutApproverGroup }),
    stagingPayout,
  });
  app.use((req, res, next) => req.path.startsWith('/api/') ? walletApi(req, res, next) : next());
  vite = await createServer({
    root: fileURLToPath(new URL('../frontend/', import.meta.url)), configFile: false,
    server: { middlewareMode: true },
  });
  app.use(vite.middlewares);
  server = await new Promise((resolve, reject) => {
    const listener = app.listen(0, '127.0.0.1', () => resolve(listener));
    listener.once('error', reject);
  });
  const origin = 'http://127.0.0.1:' + server.address().port;
  browser = await chromium.launch(process.platform === 'win32' ? { channel: 'msedge' } : {});
  const page = await browser.newPage();
  let challenge, callback, nonce, requestedScope, issuedAccessToken;
  let memberSubject = 'browser-fixture';
  let approver = false;
  const headers = { 'access-control-allow-origin': origin };
  await page.route(issuer + '/**', async route => {
    const url = new URL(route.request().url());
    if (url.pathname === '/.well-known/openid-configuration') {
      return route.fulfill({ headers, json: {
        issuer, authorization_endpoint: issuer + '/authorize', token_endpoint: issuer + '/token',
      } });
    }
    if (url.pathname === '/authorize') {
      const params = url.searchParams;
      assert.equal(params.get('response_type'), 'code');
      assert.equal(params.get('code_challenge_method'), 'S256');
      assert.equal(params.get('resource'), audience);
      assert.equal(params.get('redirect_uri'), origin + '/auth/callback');
      challenge = params.get('code_challenge');
      nonce = params.get('nonce');
      requestedScope = params.get('scope');
      callback = params.get('redirect_uri') + '?code=fixture&state=' + encodeURIComponent(params.get('state'));
      return route.fulfill({ status: 302, headers: { location: callback } });
    }
    if (url.pathname === '/token') {
      const payload = new URLSearchParams(route.request().postData());
      assert.equal(payload.get('code'), 'fixture');
      const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(payload.get('code_verifier')));
      assert.equal(Buffer.from(digest).toString('base64url'), challenge);
      const reviewing = requestedScope.includes('wallet:review');
      const token = (type, target, claims) => new SignJWT(claims)
        .setProtectedHeader({ alg: 'RS256', typ: type }).setIssuer(issuer).setAudience(target)
        .setSubject(reviewing ? 'reviewer-fixture' : memberSubject)
        .setJti(randomUUID()).setIssuedAt().setExpirationTime('5m').sign(privateKey);
      issuedAccessToken = await token('at+jwt', audience, {
        client_id: clientId, scope: requestedScope,
        ...(reviewing && { groups: [reviewerGroup, ...(approver ? [payoutApproverGroup] : [])], wallet_ids: [knownWallet.id] }),
      });
      return route.fulfill({ headers, json: {
        id_token: await token('JWT', clientId, nonce ? { nonce } : {}),
        access_token: issuedAccessToken, expires_in: 300, token_type: 'Bearer',
      } });
    }
    return route.abort();
  });
  await page.goto(origin + '/wallet');
  await page.getByRole('button', { name: 'Sign in with VELOOP' }).click();
  await page.getByRole('heading', { name: 'Available balance' }).waitFor();
  assert.match(await page.locator('.balance-value').innerText(), /^0 VEs$/);
  assert.equal(await page.getByRole('button', { name: 'Withdraw rewards' }).count(), 0);
  assert.equal((await page.request.get(origin + '/api/payout/options', { headers: { authorization: 'Bearer ' + issuedAccessToken } })).status(), 403);
  await page.getByRole('button', { name: 'Sign out of wallet' }).click();
  await page.getByRole('button', { name: 'Sign in with VELOOP' }).waitFor();
  await page.goto(callback);
  await page.getByRole('alert').filter({ hasText: 'Unable to complete VELOOP sign-in' }).waitFor();
  console.log('PASS platform browser: OIDC code and PKCE, zero-credit enrollment, wallet sign-out, callback replay rejected');
  await page.getByRole('button', { name: 'Sign in as reviewer' }).click();
  await page.getByRole('heading', { name: 'Platform review' }).waitFor();
  await page.getByRole('heading', { name: 'Wallet ledger' }).waitFor();
  assert.equal(await page.getByLabel('Wallet', { exact: true }).inputValue(), knownWallet.id);
  assert.equal(await page.getByRole('option').count(), 1);
  assert.equal(await page.getByRole('button', { name: 'Approve withdrawal' }).count(), 0);
  await page.getByRole('button', { name: 'Sign out of wallet' }).click();
  await page.getByRole('button', { name: 'Sign in as reviewer' }).waitFor();
  console.log('PASS reviewer browser: provider sign-in, assigned wallet only, ledger view, and sign-out');

  async function signOut() {
    await page.getByRole('button', { name: 'Sign out of wallet' }).click();
  }
  async function openMemberPayout() {
    await page.getByRole('button', { name: 'Sign in with VELOOP' }).click();
    await page.getByRole('button', { name: 'Withdraw rewards' }).click();
    await page.getByLabel('Payout amount').locator('option[value=staging_upi]').waitFor({ state: 'attached' });
  }
  async function requestPayout(destination) {
    await page.getByLabel('Payout amount').selectOption('staging_upi');
    await page.getByLabel('UPI ID', { exact: true }).fill(destination);
    await page.getByRole('button', { name: 'Review withdrawal' }).click();
    await page.getByRole('button', { name: 'Confirm withdrawal' }).click();
  }
  const withdrawals = page.locator('.recent-withdrawals');
  const decisionUrl = id => origin + '/api/platform/review/wallets/' + knownWallet.id + '/withdrawals/' + id + '/decision';
  memberSubject = 'review-wallet-fixture';
  await openMemberPayout();
  await requestPayout('wrong@sample');
  await page.getByRole('alert').filter({ hasText: 'Enter the assigned staging UPI ID.' }).waitFor();
  assert.equal(await Withdrawal.countDocuments({ userId: knownWallet.id }), 0);
  await requestPayout(upiId);
  await withdrawals.getByText('pending', { exact: true }).waitFor();
  const first = await Withdrawal.findOne({ userId: knownWallet.id });
  assert.equal(payoutPosts, 0);
  assert.equal((await Wallet.findById(knownWallet.id)).balances.ves, 460);
  await signOut();

  await page.getByRole('button', { name: 'Sign in as reviewer' }).click();
  await page.getByRole('heading', { name: 'Recent withdrawals' }).waitFor();
  assert.equal(await page.getByRole('button', { name: 'Approve withdrawal' }).count(), 0);
  const denied = await page.request.post(decisionUrl(first.id), {
    headers: { authorization: 'Bearer ' + issuedAccessToken }, data: { action: 'approve' },
  });
  assert.equal(denied.status(), 403);
  await signOut();

  approver = true;
  await page.getByRole('button', { name: 'Sign in as reviewer' }).click();
  await page.getByRole('button', { name: 'Approve withdrawal' }).click();
  await page.getByRole('button', { name: 'Confirm sandbox payout' }).click();
  await page.getByText('Payout submitted to the UPI sandbox.', { exact: true }).waitFor();
  const retry = await page.request.post(decisionUrl(first.id), {
    headers: { authorization: 'Bearer ' + issuedAccessToken }, data: { action: 'approve' },
  });
  assert.equal(retry.status(), 200);
  assert.equal(payoutPosts, 1);
  providerStatus = 'processed';
  await page.getByRole('button', { name: 'Check provider status' }).click();
  await page.getByText('Provider confirmed the payout.', { exact: true }).waitFor();
  providerStatus = 'reversed';
  await page.getByRole('button', { name: 'Check provider status' }).click();
  await page.getByText('Provider confirmed the reversal. Credits were refunded.', { exact: true }).waitFor();
  await page.getByRole('button', { name: 'View audit trail' }).click();
  await page.getByText('APPROVED → REJECTED', { exact: true }).waitFor();
  assert.equal(await Ledger.countDocuments({ withdrawalId: first.id, source: 'WITHDRAWAL_REVERSAL' }), 1);
  await signOut();

  await openMemberPayout();
  await withdrawals.getByText(/Refunded/).waitFor();
  await requestPayout(upiId);
  await withdrawals.getByText('pending', { exact: true }).waitFor();
  await signOut();
  await page.getByRole('button', { name: 'Sign in as reviewer' }).click();
  await page.getByRole('button', { name: 'Reject withdrawal' }).click();
  await page.getByLabel('Rejection reason').fill('Staging rejection test');
  await page.getByRole('button', { name: 'Confirm rejection' }).click();
  await page.getByText('Withdrawal rejected and credits refunded.', { exact: true }).waitFor();
  assert.equal(payoutPosts, 1);
  assert.equal((await Wallet.findById(knownWallet.id)).balances.ves, 500);
  assert.equal((await reconcileWallet(knownWallet.id)).consistent, true);
  console.log('PASS staging UPI browser: beneficiary check, request, permission denial, approval, one dispatch, settlement, late reversal, and rejection refund');
} finally {
  await browser?.close();
  await vite?.close();
  if (server) await new Promise(resolve => server.close(resolve));
  await mongoose.disconnect();
  await mongo?.stop();
}
