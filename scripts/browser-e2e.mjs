import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { mkdir } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import express from 'express';
import mongoose from 'mongoose';
import { MongoMemoryReplSet } from 'mongodb-memory-server';
import { chromium } from 'playwright';
import { createApp } from '../backend/src/app.js';
import { connectDatabase, Ledger, WithdrawalEvent } from '../backend/src/models.js';
import { seedPayoutOptions } from '../backend/src/payout.js';

const secret = () => randomBytes(32).toString('hex');
const reviewer = { code: secret(), role: 'reviewer' };
const observer = { code: secret(), role: 'observer' };
const bearer = token => ({ Authorization: 'Bearer ' + token });
const dist = fileURLToPath(new URL('../frontend/dist/', import.meta.url));
const root = express();
const screenshots = process.env.WALLET_E2E_SCREENSHOTS && join(tmpdir(), 'veloop-wallet-e2e');
let mongo;
let server;
let browser;

async function signIn(page, code) {
  await page.goto('/admin');
  await page.getByLabel('Access code').fill(code);
  await page.getByRole('button', { name: 'Sign in', exact: true }).click();
  await page.getByRole('heading', { name: 'Reviewer workspace' }).waitFor();
}

async function wallet(context, { checkLanding = false } = {}) {
  const page = await context.newPage();
  await page.goto('/wallet');
  if (checkLanding) {
    await page.getByRole('heading', { name: 'Rewards wallet', exact: true }).waitFor();
    await verifyResponsiveLayout(page);
    await screenshot(page, 'landing-mobile');
  }
  await page.getByRole('button', { name: 'Open review wallet' }).click();
  await page.getByRole('heading', { name: 'Available balance' }).waitFor();
  return page;
}

async function screenshot(page, name) {
  if (screenshots) await page.screenshot({ path: join(screenshots, name + '.png'), fullPage: true });
}

async function verifyResponsiveLayout(page) {
  const viewport = page.viewportSize();
  for (const width of [320, 390, 768]) {
    await page.setViewportSize({ width, height: viewport.height });
    assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true,
      new URL(page.url()).pathname + ' overflowed at ' + width + 'px');
  }
  await page.setViewportSize(viewport);
}

async function submit(page, { loseReceipt = false } = {}) {
  await page.getByRole('link', { name: 'Withdraw', exact: true }).click();
  await page.getByLabel('Payout amount').selectOption('upi_100');
  await page.getByLabel('UPI ID').fill('invalid');
  await page.getByRole('button', { name: 'Review withdrawal', exact: true }).click();
  await page.getByRole('alert').filter({ hasText: 'name@provider' }).waitFor();
  await page.getByRole('button', { name: 'Use sample UPI ID' }).click();
  await page.getByRole('button', { name: 'Review withdrawal', exact: true }).click();
  if (loseReceipt) {
    await page.getByRole('heading', { name: 'Confirm withdrawal' }).waitFor();
    await verifyResponsiveLayout(page);
    await screenshot(page, 'withdrawal-review-mobile');
    await page.route('**/api/withdrawals', async route => {
      const committed = await route.fetch();
      assert.equal(committed.status(), 201);
      await route.abort('failed');
    }, { times: 1 });
    await page.getByRole('button', { name: 'Confirm withdrawal', exact: true }).click();
    await page.getByRole('alert').filter({ hasText: 'Check your receipt' }).waitFor();
    await page.getByRole('button', { name: 'End demo', exact: true }).click();
    await page.getByRole('button', { name: 'Open review wallet' }).click();
    await page.getByRole('button', { name: 'Check receipt' }).click();
  } else {
    await page.getByRole('button', { name: 'Confirm withdrawal', exact: true }).click();
  }
  const receipt = page.getByRole('status').filter({ hasText: 'withdrawal · pending' });
  await receipt.waitFor();
  return receipt.locator('code').innerText();
}

function queueItem(page, id) {
  return page.locator('.admin-queue li').filter({ hasText: id });
}

try {
  mongo = await MongoMemoryReplSet.create({
    binary: { version: '8.0.12' }, replSet: { count: 1, storageEngine: 'wiredTiger' },
  });
  await connectDatabase(mongo.getUri('wallet_browser_tests'));
  await seedPayoutOptions();
  root.use(createStaticAPI());
  server = await new Promise((resolve, reject) => {
    const listener = root.listen(0, '127.0.0.1', () => resolve(listener));
    listener.once('error', reject);
  });
  const baseURL = 'http://127.0.0.1:' + server.address().port;
  try {
    browser = await chromium.launch(process.platform === 'win32' ? { channel: 'msedge' } : {});
  } catch (error) {
    if (process.platform !== 'win32') throw error;
    browser = await chromium.launch();
  }
  if (screenshots) await mkdir(screenshots, { recursive: true });

  const desktop = await browser.newContext({ baseURL, viewport: { width: 1440, height: 900 } });
  desktop.setDefaultTimeout(15_000);
  const owner = await wallet(desktop);
  assert.match(await owner.locator('.balance-value').innerText(), /25,000/);
  await owner.getByLabel('Currency', { exact: true }).selectOption('gems');
  await owner.getByRole('row').filter({ hasText: 'Opening gems' }).waitFor();
  assert.equal(await owner.getByRole('row').filter({ hasText: 'Opening SVEs' }).count(), 0);
  await owner.getByLabel('Currency', { exact: true }).selectOption('');
  await owner.getByRole('row').filter({ hasText: 'Opening SVEs' }).waitFor();
  await screenshot(owner, 'wallet-desktop');
  const approvedId = await submit(owner);

  const desk = await desktop.newPage();
  await signIn(desk, observer.code);
  const readOnly = queueItem(desk, approvedId);
  await readOnly.waitFor();
  assert.equal(await readOnly.getByRole('button', { name: 'Start processing' }).count(), 0);
  assert.equal(await desk.getByRole('heading', { name: 'Wallet adjustment' }).count(), 0);
  const { token } = await (await desk.request.post('/api/admin/session', { headers: bearer(observer.code) })).json();
  const denied = await desk.request.patch('/api/admin/withdrawals/' + approvedId, {
    headers: bearer(token), data: { status: 'PROCESSING' },
  });
  assert.equal(denied.status(), 403);
  assert.equal((await denied.json()).code, 'REVIEWER_PERMISSION_DENIED');
  const invalidSession = await desk.request.get('/api/admin/withdrawals', { headers: bearer(token + 'invalid') });
  assert.equal(invalidSession.status(), 403);
  assert.equal((await invalidSession.json()).code, 'REVIEWER_SESSION_INVALID');
  await desk.getByRole('button', { name: 'Sign out' }).click();

  await signIn(desk, reviewer.code);
  await queueItem(desk, approvedId).waitFor();
  await verifyResponsiveLayout(desk);
  await desk.setViewportSize({ width: 390, height: 844 });
  await screenshot(desk, 'reviewer-mobile');
  await desk.setViewportSize({ width: 1440, height: 900 });
  await queueItem(desk, approvedId).getByRole('button', { name: 'Start processing' }).click();
  await queueItem(desk, approvedId).getByRole('button', { name: 'Confirm', exact: true }).click();
  await desk.getByText('Withdrawal marked processing.').waitFor();
  await desk.getByLabel('Queue status').selectOption('PROCESSING');
  await queueItem(desk, approvedId).getByRole('button', { name: 'Approve withdrawal' }).click();
  await queueItem(desk, approvedId).getByRole('button', { name: 'Confirm', exact: true }).click();
  await desk.getByText('Withdrawal marked approved.').waitFor();
  await desk.getByLabel('Queue status').selectOption('APPROVED');
  await queueItem(desk, approvedId).getByRole('button', { name: 'View audit trail' }).click();
  await desk.getByText(/PROCESSING → APPROVED · qa-reviewer/).waitFor();
  await owner.goto('/wallet');
  await owner.getByRole('heading', { name: 'Available balance' }).waitFor();
  assert.match(await owner.locator('.balance-value').innerText(), /5,500/);
  await owner.getByRole('region', { name: 'Latest withdrawal' }).getByText('approved', { exact: true }).waitFor();
  await owner.getByRole('row').filter({ hasText: /UPI redemption.*approved/s }).waitFor();
  await owner.getByRole('button', { name: 'Next', exact: true }).click();
  await owner.getByText('Page 2', { exact: true }).waitFor();
  await owner.getByRole('row').filter({ hasText: 'Opening demo credits' }).waitFor();
  assert.equal(await Ledger.countDocuments({ withdrawalId: approvedId, source: 'WITHDRAWAL_REVERSAL' }), 0);
  console.log('PASS desktop: currency history, observer denial, withdrawal approval, audit trail, balance and pagination');

  const mobile = await browser.newContext({ baseURL, viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true });
  mobile.setDefaultTimeout(15_000);
  const mobileOwner = await wallet(mobile, { checkLanding: true });
  await screenshot(mobileOwner, 'wallet-mobile');
  await verifyResponsiveLayout(mobileOwner);
  await mobileOwner.getByRole('link', { name: 'Withdraw', exact: true }).click();
  await mobileOwner.getByLabel('Payout amount').waitFor();
  await verifyResponsiveLayout(mobileOwner);
  await screenshot(mobileOwner, 'withdrawal-mobile');
  await mobileOwner.getByRole('link', { name: 'Wallet', exact: true }).click();
  await mobileOwner.getByRole('heading', { name: 'Available balance' }).waitFor();
  const rejectedId = await submit(mobileOwner, { loseReceipt: true });
  await desk.getByLabel('Queue status').selectOption('PENDING');
  await queueItem(desk, rejectedId).getByRole('button', { name: 'Reject', exact: true }).click();
  const rejection = queueItem(desk, rejectedId);
  await rejection.getByLabel('Reason').fill('Synthetic browser review');
  await rejection.getByRole('button', { name: 'Confirm', exact: true }).click();
  await desk.getByText('Withdrawal rejected. Wallet credits refunded.').waitFor();
  await mobileOwner.goto('/wallet');
  await mobileOwner.getByRole('row').filter({ hasText: 'Withdrawal refund' }).waitFor();
  assert.match(await mobileOwner.locator('.balance-value').innerText(), /25,000/);
  const reviewerSession = await desk.request.post('/api/admin/session', { headers: bearer(reviewer.code) });
  const retry = await desk.request.patch('/api/admin/withdrawals/' + rejectedId, {
    headers: bearer((await reviewerSession.json()).token), data: { status: 'REJECTED', reason: 'Synthetic browser review' },
  });
  assert.equal(retry.status(), 200);
  assert.equal(await Ledger.countDocuments({ withdrawalId: rejectedId, source: 'WITHDRAWAL_REVERSAL' }), 1);
  assert.equal(await WithdrawalEvent.countDocuments({ withdrawalId: rejectedId, to: 'REJECTED' }), 1);
  console.log('PASS mobile: landing, wallet, payout, confirmation and reviewer layouts at 320/390/768 px, invalid UPI, receipt recovery, rejection and one refund');

  const cancelledId = await submit(mobileOwner);
  await queueItem(desk, cancelledId).getByRole('button', { name: 'Start processing' }).click();
  await queueItem(desk, cancelledId).getByRole('button', { name: 'Confirm', exact: true }).click();
  await desk.getByText('Withdrawal marked processing.').waitFor();
  await desk.getByLabel('Queue status').selectOption('PROCESSING');
  const cancellation = queueItem(desk, cancelledId);
  await cancellation.getByRole('button', { name: 'Cancel withdrawal', exact: true }).click();
  await cancellation.getByLabel('Reason').fill('Synthetic cancellation browser check');
  await cancellation.getByRole('button', { name: 'Confirm', exact: true }).click();
  await desk.getByText('Withdrawal cancelled. Wallet credits refunded.', { exact: true }).waitFor();
  await mobileOwner.goto('/wallet');
  await mobileOwner.getByRole('row').filter({ hasText: /UPI redemption.*cancelled/s }).waitFor();
  assert.match(await mobileOwner.locator('.balance-value').innerText(), /25,000/);
  assert.equal(await Ledger.countDocuments({ withdrawalId: cancelledId, source: 'WITHDRAWAL_REVERSAL' }), 1);
  console.log('PASS cancellation: processing withdrawal cancelled in reviewer UI, one refund and reconciled balance');

  await mobileOwner.getByRole('link', { name: 'Withdraw', exact: true }).click();
  await mobileOwner.getByLabel('Payout amount').selectOption('upi_10');
  await mobileOwner.getByRole('button', { name: 'Use sample UPI ID' }).click();
  await mobileOwner.getByRole('button', { name: 'Review withdrawal', exact: true }).click();
  await mobileOwner.route('**/api/withdrawals', route => route.abort(), { times: 1 });
  await mobileOwner.getByRole('button', { name: 'Confirm withdrawal', exact: true }).click();
  await mobileOwner.getByRole('alert').filter({ hasText: 'Check your receipt' }).waitFor();
  const otherTab = await wallet(mobile);
  await otherTab.getByRole('link', { name: 'Withdraw', exact: true }).click();
  await otherTab.getByRole('button', { name: 'Check receipt' }).click();
  await otherTab.getByRole('alert').filter({ hasText: 'No receipt yet' }).waitFor();
  await otherTab.getByRole('button', { name: 'Close unresolved attempt' }).click();
  await mobileOwner.getByRole('button', { name: 'Close unresolved attempt' }).waitFor({ state: 'hidden' });
  await otherTab.goto('/wallet');
  assert.match(await otherTab.locator('.balance-value').innerText(), /25,000/);
  console.log('PASS recovery: a second tab safely closed an uncommitted attempt without a debit');
} finally {
  await browser?.close();
  if (server) await new Promise(resolve => server.close(resolve));
  await mongoose.disconnect();
  await mongo?.stop();
}

function createStaticAPI() {
  const app = express();
  app.use(express.static(dist, { index: false }));
  app.get(['/wallet', '/payout', '/admin', '/'], (_req, res) => res.sendFile(join(dist, 'index.html')));
  app.use(createApp({
    jwtSecret: secret(), payoutKey: randomBytes(32), reviewerCredentials: { 'qa-reviewer': reviewer, 'qa-observer': observer },
    demoEnabled: true,
  }));
  return app;
}
