import mongoose from 'mongoose';
import { currencies, Ledger, User, Wallet, Withdrawal } from './models.js';
import { PayoutError } from './payout.js';

export async function adjustWallet(userId, input, actor) {
  const { adjustmentId, currency, type, amount, description } = input ?? {};
  if (!input || typeof input !== 'object' || Array.isArray(input)
    || Object.keys(input).some(field => !['adjustmentId', 'currency', 'type', 'amount', 'description'].includes(field))
    || !/^[a-zA-Z0-9_-]{8,80}$/.test(typeof adjustmentId === 'string' ? adjustmentId : '')
    || !currencies.includes(currency) || !['CREDIT', 'DEBIT'].includes(type)
    || !Number.isSafeInteger(amount) || amount < 1
    || typeof description !== 'string' || !description.trim() || description.length > 200) {
    throw new PayoutError(422, 'INVALID_ADJUSTMENT', 'Provide an adjustment ID, currency, type, positive integer amount and description.');
  }

  return applyLedgerChange({
    userId, identity: { userId, adjustmentId }, currency, type, amount, description: description.trim(),
    actor, source: type === 'CREDIT' ? 'ADMIN_CREDIT' : 'ADMIN_DEBIT',
  });
}

export async function creditPlatformReward(input, actor) {
  const { walletId, eventId, currency, amount } = input ?? {};
  if (!input || typeof input !== 'object' || Array.isArray(input) ||
      Object.keys(input).some(field => !['walletId', 'eventId', 'currency', 'amount'].includes(field)) ||
      !mongoose.isObjectIdOrHexString(walletId) || typeof eventId !== 'string' ||
      !/^[a-zA-Z0-9_-]{8,80}$/.test(eventId) || !currencies.includes(currency) ||
      !Number.isSafeInteger(amount) || amount < 1) {
    throw new PayoutError(422, 'INVALID_REWARD_EVENT', 'Provide a wallet ID, a unique event ID, a currency, and a positive integer amount.');
  }
  const applyReward = () => applyLedgerChange({
    userId: walletId, identity: { rewardEventId: eventId }, currency, type: 'CREDIT', amount,
    description: 'Platform reward', actor, source: 'PLATFORM_REWARD',
  });
  try {
    return await applyReward();
  } catch (error) {
    if (error.code !== 11000 || !error.keyPattern?.rewardEventId) throw error;
    return applyReward();
  }
}

function applyLedgerChange({ userId, identity, currency, type, amount, description, actor, source }) {
  const path = 'balances.' + currency;
  const credit = type === 'CREDIT';
  const delta = credit ? amount : -amount;
  const reward = source === 'PLATFORM_REWARD';
  return mongoose.connection.transaction(async session => {
    if (reward && !await User.exists({
      _id: userId, demo: false, platformIdentity: { $type: 'string' },
    }).session(session)) {
      throw new PayoutError(404, 'WALLET_NOT_FOUND', 'Platform wallet not found.');
    }
    const existing = await Ledger.findOne(identity).session(session).lean();
    if (existing) {
      if (String(existing.userId) !== String(userId).toLowerCase() || existing.currency !== currency ||
          existing.type !== type || existing.amount !== amount || existing.description !== description) {
        if (reward) throw new PayoutError(409, 'REWARD_EVENT_CONFLICT', 'This event ID already belongs to another credit.');
        throw new PayoutError(409, 'ADJUSTMENT_CONFLICT', 'This adjustment ID already belongs to another entry.');
      }
      return { entry: existing, replayed: true };
    }

    const limit = credit ? { $lte: Number.MAX_SAFE_INTEGER - amount } : { $gte: amount };
    const previous = await Wallet.findOneAndUpdate({ _id: userId, [path]: limit },
      { $inc: { [path]: delta } }, { session, returnDocument: 'before' }).lean();
    if (!previous) {
      if (!await Wallet.exists({ _id: userId }).session(session)) {
        throw new PayoutError(404, 'WALLET_NOT_FOUND', 'Wallet not found.');
      }
      throw new PayoutError(409, 'BALANCE_LIMIT', 'The adjustment would take the balance outside its allowed range.');
    }

    const balanceBefore = previous.balances[currency];
    const balanceAfter = balanceBefore + delta;
    if (credit) {
      // The provider may reverse an approved sandbox payout after marking it processed.
      const [open] = await Withdrawal.aggregate([
        { $match: { userId: previous._id, currency, $or: [
          { status: { $in: ['PENDING', 'PROCESSING'] } },
          { status: 'APPROVED', 'sandbox.providerId': { $exists: true } },
        ] } },
        { $group: { _id: null, total: { $sum: { $toDecimal: { $toLong: '$cost' } } } } },
      ]).session(session);
      if (open && BigInt(open.total.toString()) > BigInt(Number.MAX_SAFE_INTEGER - balanceAfter)) {
        throw new PayoutError(409, 'BALANCE_LIMIT', 'The adjustment would leave no room for pending refunds.');
      }
    }

    const [entry] = await Ledger.create([{
      ...identity, userId, currency, type, amount, balanceBefore, balanceAfter, source, description, actor,
    }], { session });
    return { entry, replayed: false };
  }, { writeConcern: { w: 'majority' } });
}
