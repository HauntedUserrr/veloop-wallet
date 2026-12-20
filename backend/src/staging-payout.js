import { createHash } from 'node:crypto';
import { razorpayTestPayouts } from './razorpay-sandbox.js';
import mongoose from 'mongoose';
import { currencies, Withdrawal, WithdrawalEvent } from './models.js';
import { PayoutError, payoutDestination, refundWithdrawal, submitWithdrawal, withdrawalView } from './payout.js';

const majority = { w: 'majority' };
const settlementActor = 'razorpayx-test-reconciliation';

const optionId = 'staging_upi';

export function stagingPayoutsFromEnv(env) {
  if (env.WALLET_PAYOUT_MODE === undefined) return undefined;
  if (env.WALLET_PAYOUT_MODE !== 'razorpay-test' || !env.STAGING_PAYOUT_MONGO_URI ||
      env.STAGING_PAYOUT_MONGO_URI === env.MONGO_URI || !/^[a-f\d]{64}$/i.test(env.STAGING_PAYOUT_KEY ?? '') ||
      !/^acc_[a-zA-Z0-9]+$/.test(env.RAZORPAY_TEST_MERCHANT_ID ?? '')) {
    throw new Error('Configure an isolated database, encryption key and merchant for test-mode payouts.');
  }
  return stagingPayouts({
    adapter: razorpayTestPayouts({
      keyId: env.RAZORPAY_TEST_KEY_ID, keySecret: env.RAZORPAY_TEST_KEY_SECRET,
      accountNumber: env.RAZORPAY_TEST_ACCOUNT_NUMBER,
    }),
    accountScope: createHash('sha256').update(JSON.stringify([
      env.RAZORPAY_TEST_MERCHANT_ID, env.RAZORPAY_TEST_ACCOUNT_NUMBER,
    ])).digest('hex'),
    walletId: env.STAGING_TEST_WALLET_ID, fundAccountId: env.STAGING_TEST_FUND_ACCOUNT_ID,
    currency: env.STAGING_PAYOUT_CURRENCY, cost: Number(env.STAGING_PAYOUT_COST),
    amountPaise: Number(env.STAGING_PAYOUT_AMOUNT_PAISE), operator: env.STAGING_PAYOUT_OPERATOR,
    keys: { current: Buffer.from(env.STAGING_PAYOUT_KEY, 'hex'), version: 'sandbox-v1', previous: {} },
  });
}

export function stagingPayouts({ adapter, accountScope, walletId, fundAccountId, currency, cost, amountPaise, operator, keys }) {
  if (!/^[a-f\d]{64}$/.test(accountScope ?? '') || typeof walletId !== 'string' ||
      !mongoose.isObjectIdOrHexString(walletId) || !/^fa_[a-zA-Z0-9]+$/.test(fundAccountId ?? '') ||
      !currencies.includes(currency) || !Number.isSafeInteger(cost) || cost < 1 ||
      !Number.isSafeInteger(amountPaise) || amountPaise < 100 || !/^[a-zA-Z0-9_-]{3,64}$/.test(operator ?? '')) {
    throw new Error('Configure the authorized staging wallet, beneficiary, quote and operator.');
  }
  const sandbox = { accountScope, fundAccountId, currency, cost, amountPaise, operator };
  const option = { id: optionId, method: 'upi', currency, cost, amountPaise, destinationField: 'upiId' };

  function identity(id) {
    if (!mongoose.isObjectIdOrHexString(id)) throw new PayoutError(422, 'INVALID_WITHDRAWAL_ID', 'Invalid withdrawal ID.');
    return { _id: id, userId: walletId, 'sandbox.accountScope': accountScope };
  }

  async function find(id) {
    const record = await Withdrawal.findOne(identity(id)).select('+sandbox').lean();
    if (!record) throw new PayoutError(404, 'STAGING_PAYOUT_NOT_FOUND', 'Staging payout not found in this account.');
    return record;
  }

  function providerRequest(record) {
    return { withdrawalId: String(record._id), fundAccountId: record.sandbox.fundAccountId, amountPaise: record.amountPaise };
  }

  async function reconcile(id, recoveredProviderId) {
    const record = await find(id);
    if (!['PROCESSING', 'APPROVED'].includes(record.status)) {
      return { state: record.status, providerId: record.sandbox.providerId };
    }
    const providerId = record.sandbox.providerId ?? recoveredProviderId;
    if (!providerId || (recoveredProviderId && !['SUBMITTING', 'UNCERTAIN'].includes(record.sandbox.dispatch))) {
      throw new PayoutError(409, 'PAYOUT_ID_REQUIRED', 'Resolve the original dispatch and supply its verified provider ID.');
    }
    const observed = await adapter.fetchStatus({ ...providerRequest(record), providerId });

    return mongoose.connection.transaction(async session => {
      const payout = await Withdrawal.findOne(identity(id)).select('+sandbox').session(session);
      if (!payout) throw new PayoutError(404, 'STAGING_PAYOUT_NOT_FOUND', 'Staging payout not found in this account.');
      if (payout.sandbox.providerId && payout.sandbox.providerId !== observed.providerId) {
        throw new PayoutError(409, 'PROVIDER_PAYOUT_CONFLICT', 'The stored provider payout ID differs.');
      }
      const from = payout.status;
      if (from !== 'PROCESSING' && !(from === 'APPROVED' && observed.status === 'reversed')) {
        return { state: from, providerId: payout.sandbox.providerId, providerStatus: payout.sandbox.providerStatus };
      }
      payout.sandbox.set({ dispatch: 'TRACKING', providerId: observed.providerId, providerStatus: observed.status });
      if (observed.status === 'processed') payout.status = 'APPROVED';
      if (observed.status === 'reversed') {
        await refundWithdrawal(payout, settlementActor, session);
        payout.status = 'REJECTED';
        payout.rejectionReason = 'Sandbox provider confirmed reversal.';
      }
      await payout.save({ session });
      if (payout.status !== from) await WithdrawalEvent.create([{
        withdrawalId: id, from, to: payout.status, actor: settlementActor,
        reason: payout.rejectionReason,
      }], { session });
      return { state: payout.status, providerId: observed.providerId, providerStatus: observed.status };
    }, { writeConcern: majority });
  }

  async function decide(id, actor, status, reason) {
    return mongoose.connection.transaction(async session => {
      const payout = await Withdrawal.findOne(identity(id)).select('+sandbox').session(session);
      if (!payout) throw new PayoutError(404, 'STAGING_PAYOUT_NOT_FOUND', 'Staging payout not found.');
      if (payout.status === status && status !== 'PROCESSING') return withdrawalView(payout);
      if (status === 'PROCESSING' && payout.status === 'PROCESSING') return withdrawalView(payout);
      if (payout.status !== 'PENDING' || payout.sandbox.dispatch !== 'AWAITING_REVIEW') {
        throw new PayoutError(409, 'INVALID_TRANSITION', 'This payout is no longer awaiting approval.');
      }
      if (status === 'PROCESSING') {
        payout.sandbox.dispatch = 'READY';
      } else {
        await refundWithdrawal(payout, actor, session);
        payout.rejectionReason = reason;
      }
      payout.status = status;
      await payout.save({ session });
      await WithdrawalEvent.create([{ withdrawalId: id, from: 'PENDING', to: status, actor, reason }], { session });
      return withdrawalView(payout);
    }, { writeConcern: majority });
  }

  return {
    walletId: walletId.toLowerCase(), option,
    async reviewStates(ids) {
      const records = await Withdrawal.find({
        _id: { $in: ids }, userId: walletId, 'sandbox.accountScope': accountScope,
      }).select('+sandbox').lean();
      return Object.fromEntries(records.map(({ _id, sandbox }) => [String(_id), sandbox.dispatch]));
    },
    async request(body, idempotencyKey) {
      if (body?.optionId !== optionId || body.quotedCost !== cost || body.quotedAmountPaise !== amountPaise) {
        throw new PayoutError(409, 'QUOTE_CHANGED', 'Refresh the withdrawal quote before continuing.');
      }
      const upiId = typeof body.upiId === 'string' && body.upiId.trim().toLowerCase();
      if (!upiId || upiId.length > 192) throw new PayoutError(422, 'INVALID_UPI_ID', 'Enter the assigned staging UPI ID.');
      try {
        await adapter.verifyFundAccount(fundAccountId, upiId);
      } catch (error) {
        if (error.code === 'STAGING_BENEFICIARY_MISMATCH') {
          throw new PayoutError(422, error.code, 'Enter the assigned staging UPI ID.');
        }
        throw new PayoutError(502, 'STAGING_BENEFICIARY_UNAVAILABLE', 'The test beneficiary could not be verified. Try again.');
      }
      return submitWithdrawal(walletId, body, idempotencyKey, keys, { ...sandbox, requiresReview: true, operator: walletId });
    },
    authorize: (id, actor) => decide(id, actor, 'PROCESSING'),
    reject: (id, actor, reason) => decide(id, actor, 'REJECTED', reason),
    cancel: id => decide(id, walletId, 'CANCELLED', 'Cancelled by the wallet owner before approval.'),
    async queue(idempotencyKey, testUpiId) {
      const upiId = testUpiId.trim().toLowerCase();
      await adapter.verifyFundAccount(fundAccountId, upiId);
      return submitWithdrawal(walletId, {
        optionId, upiId, quotedCost: cost, quotedAmountPaise: amountPaise,
      }, idempotencyKey, keys, sandbox);
    },
    async dispatch(id) {
      const filter = { ...identity(id), status: 'PROCESSING', 'sandbox.dispatch': 'READY' };
      const pending = await Withdrawal.findOne(filter).select('+sandbox +encryptedDestination +payoutKeyVersion').lean();
      if (pending) await adapter.verifyFundAccount(pending.sandbox.fundAccountId, payoutDestination(pending, keys));
      const record = pending && await Withdrawal.findOneAndUpdate(filter, { $set: { 'sandbox.dispatch': 'SUBMITTING' } },
        { returnDocument: 'after', writeConcern: majority }).select('+sandbox').lean();
      if (!record) {
        const existing = await find(id);
        return { state: existing.status, dispatch: existing.sandbox.dispatch, providerId: existing.sandbox.providerId };
      }
      let submitted;
      try {
        submitted = await adapter.submit(providerRequest(record));
      } catch {
        await Withdrawal.updateOne(
          { ...identity(id), 'sandbox.dispatch': 'SUBMITTING' },
          { $set: { 'sandbox.dispatch': 'UNCERTAIN' } }, { writeConcern: majority },
        );
        return { state: 'PROCESSING', dispatch: 'UNCERTAIN' };
      }
      const saved = await Withdrawal.updateOne(
        { ...identity(id), 'sandbox.dispatch': 'SUBMITTING' },
        { $set: { 'sandbox.dispatch': 'TRACKING', 'sandbox.providerId': submitted.providerId } },
        { writeConcern: majority },
      );
      if (!saved.modifiedCount) throw new PayoutError(409, 'PROVIDER_PAYOUT_CONFLICT', 'Check the provider ID recorded during recovery.');
      return { state: 'PROCESSING', dispatch: 'TRACKING', providerId: submitted.providerId };
    },
    reconcile,
  };
}
