import { createCipheriv, createDecipheriv, createHmac, hkdfSync, randomBytes } from 'node:crypto';
import mongoose from 'mongoose';
import { Ledger, PayoutOption, RetiredWithdrawal, User, Wallet, Withdrawal, WithdrawalEvent } from './models.js';

export class PayoutError extends Error {
  constructor(status, code, message) {
    super(message);
    this.status = status;
    this.code = code;
  }
}

const upiTiers = [
  [10, 2400], [25, 5800], [50, 10000], [100, 19500], [150, 28500],
  [300, 52500], [500, 80500], [1000, 150000],
];

export async function seedPayoutOptions() {
  await PayoutOption.bulkWrite(upiTiers.map(([rupees, cost]) => ({
    updateOne: {
      filter: { _id: `upi_${rupees}` },
      update: { $setOnInsert: { method: 'upi', currency: 'ves', cost, amountPaise: rupees * 100, active: true } },
      upsert: true,
    },
  })));
}

export async function payoutOptions() {
  const options = await PayoutOption.find({ active: true }).sort({ amountPaise: 1, _id: 1 }).lean();
  return options.map(({ _id, method, currency, cost, amountPaise }) => ({
    id: _id, method, currency, cost, amountPaise, destinationField: 'upiId',
  }));
}

function requestDetails(body, key) {
  if (typeof key !== 'string' || !/^[a-zA-Z0-9_-]{16,128}$/.test(key)) {
    throw new PayoutError(422, 'INVALID_IDEMPOTENCY_KEY', 'Provide an Idempotency-Key of 16 to 128 letters, digits, hyphens or underscores.');
  }
  if (!body || typeof body !== 'object' || Array.isArray(body)
      || Object.keys(body).some(field => !['optionId', 'upiId', 'quotedCost', 'quotedAmountPaise'].includes(field))
      || typeof body.optionId !== 'string' || !/^[a-z0-9_]{1,64}$/.test(body.optionId)
      || ['quotedCost', 'quotedAmountPaise'].some(field => body[field] !== undefined && (!Number.isSafeInteger(body[field]) || body[field] < 1))) {
    throw new PayoutError(422, 'INVALID_WITHDRAWAL', 'Provide optionId and upiId, with optional quote values.');
  }
  const upiId = typeof body.upiId === 'string' ? body.upiId.trim().toLowerCase() : '';
  if (!/^[a-z0-9][a-z0-9._-]{1,127}@[a-z0-9][a-z0-9.-]{1,63}$/.test(upiId)) {
    throw new PayoutError(422, 'INVALID_UPI_ID', 'Enter a UPI ID in the form name@provider.');
  }
  return { optionId: body.optionId, upiId, quotedCost: body.quotedCost, quotedAmountPaise: body.quotedAmountPaise };
}

function encryptDestination(upiId, key, id) {
  const iv = randomBytes(12);
  const cipher = createCipheriv('aes-256-gcm', key, iv);
  cipher.setAAD(Buffer.from(String(id)));
  const ciphertext = Buffer.concat([cipher.update(upiId, 'utf8'), cipher.final()]);
  return [iv, cipher.getAuthTag(), ciphertext].map(part => part.toString('base64url')).join('.');
}

export function withdrawalView(record) {
  const { _id, optionId, method, currency, cost, amountPaise, status, ledgerId,
    refundLedgerId, rejectionReason, createdAt, updatedAt } = record;
  return { id: String(_id), optionId, method, currency, cost, amountPaise, status,
    ledgerId: String(ledgerId), refundLedgerId, rejectionReason, createdAt, updatedAt };
}

function fingerprintFor(quote, key, version) {
  const signingKey = version ? hkdfSync('sha256', key, '', 'veloop-withdrawal-fingerprint', 32) : key;
  return createHmac('sha256', signingKey).update(JSON.stringify(quote)).digest('hex');
}

function destinationKey(version, keys) {
  const previousVersion = version ?? 'legacy';
  const previousKey = Object.hasOwn(keys.previous, previousVersion) ? keys.previous[previousVersion] : undefined;
  const key = version === keys.version ? keys.current
    : previousKey ?? (!version && keys.version === 'v1' ? keys.current : undefined);
  if (!key) throw new PayoutError(503, 'PAYOUT_KEY_UNAVAILABLE', 'The original payout key is temporarily unavailable.');
  return key;
}

export function payoutDestination(record, keys) {
  const key = destinationKey(record.payoutKeyVersion, keys);
  const [iv, tag, ciphertext] = record.encryptedDestination.split('.').map(part => Buffer.from(part, 'base64url'));
  const decipher = createDecipheriv('aes-256-gcm', key, iv);
  decipher.setAAD(Buffer.from(String(record._id)));
  decipher.setAuthTag(tag);
  return Buffer.concat([decipher.update(ciphertext), decipher.final()]).toString('utf8');
}

function existingWithdrawal(record, quote, keys) {
  const version = record.payoutKeyVersion;
  if (record.requestFingerprint !== fingerprintFor(quote, destinationKey(version, keys), version)) {
    throw new PayoutError(409, 'IDEMPOTENCY_CONFLICT', 'This request key already belongs to another withdrawal.');
  }
  return { withdrawal: withdrawalView(record), replayed: true };
}

export async function submitWithdrawal(userId, body, idempotencyKey, keys, sandbox) {
  const { optionId, upiId, quotedCost, quotedAmountPaise } = requestDetails(body, idempotencyKey);
  const quote = ['withdrawal', optionId, upiId, quotedCost ?? null];
  if (quotedAmountPaise !== undefined) quote.push(quotedAmountPaise);
  if (sandbox) quote.push('sandbox', sandbox.accountScope, sandbox.fundAccountId, sandbox.currency, sandbox.cost, sandbox.amountPaise, ...(sandbox.requiresReview ? ['review'] : []));
  const fingerprint = fingerprintFor(quote, keys.current, keys.version);
  const ownerAndKey = { userId, idempotencyKey };

  try {
    return await mongoose.connection.transaction(async session => {
      const previous = await Withdrawal.findOne(ownerAndKey).select('+requestFingerprint +payoutKeyVersion').session(session);
      if (previous) return existingWithdrawal(previous, quote, keys);

      if (sandbox && !await User.exists({ _id: userId, demo: false, platformIdentity: { $type: 'string' } }).session(session)) {
        throw new PayoutError(404, 'WALLET_NOT_FOUND', 'An enrolled staging wallet is required.');
      }
      const option = sandbox ?? await PayoutOption.findOne({ _id: optionId, method: 'upi', active: true }).session(session);
      if (!option) throw new PayoutError(422, 'OPTION_UNAVAILABLE', 'This payout option is unavailable.');
      const { currency, cost, amountPaise } = option;
      if ((quotedCost !== undefined && quotedCost !== cost)
          || (quotedAmountPaise !== undefined && quotedAmountPaise !== amountPaise)) {
        throw new PayoutError(409, 'QUOTE_CHANGED', 'The payout quote changed. Refresh the catalog and review the amount.');
      }

      const balancePath = `balances.${currency}`;
      const before = await Wallet.findOneAndUpdate(
        { _id: userId, [balancePath]: { $gte: cost } },
        { $inc: { [balancePath]: -cost } },
        { session, returnDocument: 'before' },
      ).lean();
      if (!before) {
        if (!await Wallet.exists({ _id: userId }).session(session)) {
          throw new PayoutError(404, 'WALLET_NOT_FOUND', 'Wallet not found.');
        }
        throw new PayoutError(409, 'INSUFFICIENT_BALANCE', 'Your wallet has insufficient credits for this payout.');
      }

      if (await RetiredWithdrawal.exists(ownerAndKey).session(session)) {
        throw new PayoutError(409, 'WITHDRAWAL_ATTEMPT_RETIRED', 'This withdrawal attempt was closed.');
      }
      const active = await Withdrawal.findOne({ userId, status: { $in: ['PENDING', 'PROCESSING'] } })
        .select('_id').session(session).lean();
      if (active) throw new PayoutError(409, 'WITHDRAWAL_IN_PROGRESS', 'Review your existing withdrawal before submitting another.');

      const id = new mongoose.Types.ObjectId();
      const balanceBefore = before.balances[currency];
      const [entry] = await Ledger.create([{
        userId, withdrawalId: id, currency, type: 'DEBIT', amount: cost,
        balanceBefore, balanceAfter: balanceBefore - cost,
        source: 'WITHDRAWAL', description: 'UPI redemption',
      }], { session });
      const [withdrawal] = await Withdrawal.create([{
        _id: id, ...ownerAndKey, optionId, method: 'upi', currency, cost, amountPaise,
        encryptedDestination: encryptDestination(upiId, keys.current, id), payoutKeyVersion: keys.version,
        requestFingerprint: fingerprint, ledgerId: entry._id, status: sandbox && !sandbox.requiresReview ? 'PROCESSING' : 'PENDING',
        ...(sandbox && { sandbox: { accountScope: sandbox.accountScope, fundAccountId: sandbox.fundAccountId, dispatch: sandbox.requiresReview ? 'AWAITING_REVIEW' : 'READY' } }),
      }], { session });
      await WithdrawalEvent.create([{
        withdrawalId: id, actor: sandbox?.operator ?? userId, to: withdrawal.status,
      }], { session });
      return { withdrawal: withdrawalView(withdrawal), replayed: false };
    }, { writeConcern: { w: 'majority' } });
  } catch (error) {
    if (error.code === 11000) {
      const previous = await Withdrawal.findOne(ownerAndKey).select('+requestFingerprint +payoutKeyVersion');
      if (previous) return existingWithdrawal(previous, quote, keys);
    }
    throw error;
  }
}

export function retireWithdrawalAttempt(userId, idempotencyKey) {
  return mongoose.connection.transaction(async session => {
    const locked = await Wallet.updateOne({ _id: userId }, { $inc: { withdrawalFence: 1 } }, { session });
    if (!locked.matchedCount) throw new PayoutError(404, 'WALLET_NOT_FOUND', 'Wallet not found.');
    const identity = { userId, idempotencyKey };
    const existing = await Withdrawal.findOne(identity).session(session).lean();
    if (existing) return { withdrawal: withdrawalView(existing) };
    await RetiredWithdrawal.updateOne(identity, { $setOnInsert: identity }, { upsert: true, session });
    return { retired: true };
  }, { writeConcern: { w: 'majority' } });
}

const reviewTransitions = {
  PENDING: ['PROCESSING', 'REJECTED', 'CANCELLED'],
  PROCESSING: ['APPROVED', 'REJECTED', 'CANCELLED'],
};

export async function refundWithdrawal(withdrawal, actor, session) {
  const { _id, userId, currency, cost } = withdrawal;
  const path = `balances.${currency}`;
  const before = await Wallet.findOneAndUpdate(
    { _id: userId, [path]: { $lte: Number.MAX_SAFE_INTEGER - cost } },
    { $inc: { [path]: cost } },
    { session, returnDocument: 'before' },
  ).lean();
  if (!before) throw new PayoutError(409, 'REFUND_UNAVAILABLE', 'The withdrawal could not be refunded.');
  const [entry] = await Ledger.create([{
    userId, withdrawalId: _id, currency, type: 'CREDIT', amount: cost,
    balanceBefore: before.balances[currency], balanceAfter: before.balances[currency] + cost,
    source: 'WITHDRAWAL_REVERSAL', description: 'Withdrawal refund', actor,
  }], { session });
  withdrawal.refundLedgerId = entry._id;
}

export async function reviewWithdrawal(id, body, actor, ownerId) {
  const { status, reason } = body ?? {};
  const refund = status === 'REJECTED' || status === 'CANCELLED';
  if (!body || typeof body !== 'object' || Array.isArray(body)
      || Object.keys(body).some(field => !['status', 'reason'].includes(field))
      || !['PROCESSING', 'APPROVED', 'REJECTED', 'CANCELLED'].includes(status)
      || (refund ? typeof reason !== 'string' || !reason.trim() || reason.length > 200 : reason !== undefined)) {
    throw new PayoutError(422, 'INVALID_REVIEW', 'Provide a valid status and a reason for rejection or cancellation.');
  }
  return mongoose.connection.transaction(async session => {
    const withdrawal = await Withdrawal.findOne({ _id: id, ...(ownerId && { userId: ownerId }) }).session(session);
    if (!withdrawal || !await User.exists({ _id: withdrawal.userId, demo: true }).session(session)) {
      throw new PayoutError(404, 'WITHDRAWAL_NOT_FOUND', 'Withdrawal not found.');
    }
    if (withdrawal.status === status) return withdrawalView(withdrawal);
    if ((ownerId && (status !== 'CANCELLED' || withdrawal.status !== 'PENDING')) ||
        !reviewTransitions[withdrawal.status]?.includes(status)) {
      throw new PayoutError(409, 'INVALID_TRANSITION', 'The withdrawal cannot move to this status.');
    }

    const from = withdrawal.status;
    if (refund) {
      await refundWithdrawal(withdrawal, actor, session);
      withdrawal.rejectionReason = reason.trim();
    }
    withdrawal.status = status;
    await withdrawal.save({ session });
    await WithdrawalEvent.create([{
      withdrawalId: id, actor, from, to: status,
      reason: withdrawal.rejectionReason,
    }], { session });
    return withdrawalView(withdrawal);
  }, { writeConcern: { w: 'majority' } });
}
