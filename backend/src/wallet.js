import mongoose from 'mongoose';
import { currencies, DemoBudget, Ledger, User, Wallet, Withdrawal } from './models.js';
import { PayoutError, withdrawalView } from './payout.js';

const openingCredits = [
  ['ves', 22_800, 'BONUS', 'Opening demo credits'],
  ['ves', 500, 'AD_REWARD', 'Ad reward'],
  ['ves', 200, 'DAILY_REWARD', 'Daily reward'],
  ['ves', 1500, 'REFERRAL', 'Referral reward'],
  ['sves', 5000, 'BONUS', 'Opening SVEs'],
  ['gems', 100, 'BONUS', 'Opening gems'],
  ['tokens', 500, 'BONUS', 'Opening tokens'],
  ['spins', 3, 'BONUS', 'Opening spins'],
];

function returningDemo(user) {
  if (!user.createdAt || Date.now() - user.createdAt.getTime() >= 7 * 24 * 60 * 60 * 1000) {
    throw new PayoutError(410, 'DEMO_KEY_EXPIRED', 'This demo wallet has expired. Start a fresh demo to continue.');
  }
  return { user: { id: String(user._id), name: user.name }, created: false };
}

export async function createDemoWallet(demoKeyHash, dailyLimit, mayCreate = true) {
  const existing = await User.findOne({ demoKeyHash, demo: true }).select('name createdAt').lean();
  if (existing) return returningDemo(existing);
  if (!mayCreate) throw new PayoutError(403, 'DEMO_INVITE_REQUIRED', 'Enter a demo invitation code to open a wallet.');

  const day = new Date().toISOString().slice(0, 10);
  try {
    await DemoBudget.updateOne({ _id: day }, { $setOnInsert: { issued: 0 } }, { upsert: true });
  } catch (error) {
    if (error.code !== 11000) throw error;
  }

  return mongoose.connection.transaction(async session => {
    const returning = await User.findOne({ demoKeyHash, demo: true }).select('name createdAt').session(session).lean();
    if (returning) return returningDemo(returning);

    const budget = await DemoBudget.updateOne({ _id: day, issued: { $lt: dailyLimit } },
      { $inc: { issued: 1 } }, { session });
    if (!budget.modifiedCount) {
      throw new PayoutError(429, 'DEMO_QUOTA_REACHED', 'New demo wallets are unavailable today. Try again tomorrow.');
    }
    const [user] = await User.create([{ name: 'Demo user', demo: true, demoKeyHash }], { session });
    const balances = Object.fromEntries(currencies.map(currency => [currency, 0]));
    const entries = openingCredits.map(([currency, amount, source, description]) => {
      const balanceBefore = balances[currency];
      balances[currency] += amount;
      return {
        userId: user._id, currency, amount, source, description,
        type: 'CREDIT', balanceBefore, balanceAfter: balances[currency],
      };
    });

    await Wallet.create([{ _id: user._id, balances }], { session });
    await Ledger.insertMany(entries, { session });
    return { user: { id: String(user._id), name: user.name }, created: true };
  }, { writeConcern: { w: 'majority' } }).catch(async error => {
    if (error.code !== 11000 || !error.keyPattern?.demoKeyHash) throw error;
    const winner = await User.findOne({ demoKeyHash, demo: true }).select('name createdAt').lean();
    if (!winner) throw error;
    return returningDemo(winner);
  });
}

export async function listTransactions(userId, page, limit, session = null,
  { after, currency, includeAudit = false } = {}) {
  const filter = { ...(userId && { userId }), ...(currency && { currency }) };
  if (after) {
    const anchor = await Ledger.findOne({ ...filter, _id: after }).select('createdAt').session(session).lean();
    if (!anchor) throw new PayoutError(422, 'INVALID_CURSOR', 'The history cursor does not match this wallet and currency.');
    filter.$or = [
      { createdAt: { $lt: anchor.createdAt } },
      { createdAt: anchor.createdAt, _id: { $lt: anchor._id } },
    ];
  }
  const records = await Ledger.find(filter)
    .select(includeAudit ? '' : '-actor -adjustmentId')
    .sort({ createdAt: -1, _id: -1 })
    .skip((page - 1) * limit)
    .limit(limit + 1)
    .session(session).lean();
  const visible = records.slice(0, limit);
  const linkedIds = visible.filter(entry => entry.source === 'WITHDRAWAL').map(entry => entry.withdrawalId);
  const linked = linkedIds.length ? await Withdrawal.find({ _id: { $in: linkedIds } })
    .select('status userId').session(session).lean() : [];
  const statuses = new Map(linked.map(record => [String(record._id), record]));
  for (const entry of visible) {
    const withdrawal = statuses.get(String(entry.withdrawalId));
    entry.status = entry.source === 'WITHDRAWAL' && withdrawal && String(withdrawal.userId) === String(entry.userId)
      ? withdrawal.status : 'POSTED';
  }
  const nextCursor = records.length > limit ? String(visible.at(-1)._id) : null;
  return { records: visible, page, limit, hasMore: Boolean(nextCursor) && (Boolean(after) || page < 500), nextCursor };
}

export async function listWithdrawals(filter, page, limit, session = null, admin = false) {
  const records = await Withdrawal.find(filter).sort({ createdAt: -1, _id: -1 })
    .skip((page - 1) * limit).limit(limit + 1).session(session).lean();
  return {
    records: records.slice(0, limit).map(record => ({
      ...withdrawalView(record),
      ...(admin && { userId: String(record.userId) }),
    })),
    page, limit, hasMore: page < 500 && records.length > limit,
  };
}

export function walletSnapshot(userId, page, limit, historyQuery) {
  return mongoose.connection.transaction(async session => {
    const wallet = await Wallet.findById(userId).select('balances updatedAt -_id').session(session).lean();
    if (!wallet) throw new PayoutError(404, 'WALLET_NOT_FOUND', 'Wallet not found.');
    const history = await listTransactions(userId, page, limit, session, historyQuery);
    const withdrawals = await listWithdrawals({ userId }, 1, 20, session);
    return { wallet, history, withdrawals };
  }, { readConcern: { level: 'snapshot' }, writeConcern: { w: 'majority' } });
}
