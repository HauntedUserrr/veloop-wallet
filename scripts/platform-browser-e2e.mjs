import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import express from 'express';
import { generateKeyPair, SignJWT } from 'jose';
import mongoose from 'mongoose';
import { MongoMemoryReplSet } from 'mongodb-memory-server';
import { chromium } from 'playwright';
import { createServer } from 'vite';
import { createApp } from '../backend/src/app.js';
import { connectDatabase } from '../backend/src/models.js';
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
  const app = express();
  const walletApi = createApp({
    platformIdentity: createPlatformIdentityVerifier({ issuer, clientId, audience, keys: publicKey }),
    platformReviewer: createPlatformReviewerVerifier({ issuer, clientId, audience, keys: publicKey, reviewerGroup }),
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
  let challenge, callback, nonce, requestedScope;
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
      const token = (type, target, claims) => new SignJWT(claims)
        .setProtectedHeader({ alg: 'RS256', typ: type }).setIssuer(issuer).setAudience(target)
        .setSubject('browser-fixture').setJti(randomUUID()).setIssuedAt().setExpirationTime('5m').sign(privateKey);
      return route.fulfill({ headers, json: {
        id_token: await token('JWT', clientId, nonce ? { nonce } : {}),
        access_token: await token('at+jwt', audience, {
          client_id: clientId, scope: requestedScope,
          ...(requestedScope.includes('wallet:review') && { groups: [reviewerGroup], wallet_ids: [knownWallet.id] }),
        }),
        expires_in: 300, token_type: 'Bearer',
      } });
    }
    return route.abort();
  });
  await page.goto(origin + '/wallet');
  await page.getByRole('button', { name: 'Sign in with VELOOP' }).click();
  await page.getByRole('heading', { name: 'Available balance' }).waitFor();
  assert.match(await page.locator('.balance-value').innerText(), /^0 VEs$/);
  assert.equal(await page.getByRole('link', { name: 'Withdraw rewards' }).count(), 0);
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
} finally {
  await browser?.close();
  await vite?.close();
  if (server) await new Promise(resolve => server.close(resolve));
  await mongoose.disconnect();
  await mongo?.stop();
}
