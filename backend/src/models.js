import mongoose from 'mongoose';

export const currencies = ['ves', 'sves', 'gems', 'tokens', 'spins'];
const { ObjectId } = mongoose.Schema.Types;

const user = new mongoose.Schema({
  name: { type: String, required: true },
  demo: { type: Boolean, default: false },
  demoKeyHash: { type: String, select: false },
  platformIdentity: { type: String, select: false },
}, { timestamps: true });

user.index({ demoKeyHash: 1 }, { unique: true, partialFilterExpression: { demoKeyHash: { $type: 'string' } } });
user.index({ platformIdentity: 1 }, { unique: true, partialFilterExpression: { platformIdentity: { $type: 'string' } } });

const demoBudget = new mongoose.Schema({
  _id: String,
  issued: { type: Number, required: true },
}, { versionKey: false });

const loginSession = new mongoose.Schema({
  _id: String,
  audience: { type: String, required: true },
  subject: { type: String, required: true },
  expiresAt: { type: Date, required: true, expires: 0 },
}, { versionKey: false });

const retiredWithdrawal = new mongoose.Schema({
  userId: { type: ObjectId, required: true },
  idempotencyKey: { type: String, required: true },
}, { timestamps: true });
retiredWithdrawal.index({ userId: 1, idempotencyKey: 1 }, { unique: true });

const rateBucket = new mongoose.Schema({
  _id: String,
  total: { type: Number, required: true },
  expiresAt: { type: Date, required: true, expires: 0 },
}, { versionKey: false });

const wallet = new mongoose.Schema({
  withdrawalFence: Number,
  _id: { type: ObjectId, ref: 'User' },
  balances: Object.fromEntries(currencies.map(currency => [currency, {
    type: Number, required: true, min: 0, validate: Number.isSafeInteger,
  }])),
}, { timestamps: true });

const entry = new mongoose.Schema({
  userId: { type: ObjectId, ref: 'User', required: true },
  withdrawalId: { type: ObjectId, ref: 'Withdrawal' },
  adjustmentId: String,
  rewardEventId: { type: String, select: false },
  actor: String,
  currency: { type: String, enum: currencies, required: true },
  type: { type: String, enum: ['CREDIT', 'DEBIT'], required: true },
  amount: { type: Number, required: true, min: 1, validate: Number.isSafeInteger },
  balanceBefore: { type: Number, required: true, min: 0, validate: Number.isSafeInteger },
  balanceAfter: { type: Number, required: true, min: 0, validate: Number.isSafeInteger },
  source: { type: String, required: true },
  description: { type: String, required: true },
}, { timestamps: { createdAt: true, updatedAt: false } });
entry.index({ userId: 1, createdAt: -1, _id: -1 });
entry.index({ userId: 1, currency: 1, createdAt: -1, _id: -1 });
entry.index({ createdAt: -1, _id: -1 });
entry.index({ withdrawalId: 1 }, {
  unique: true,
  partialFilterExpression: { withdrawalId: { $type: 'objectId' }, source: 'WITHDRAWAL_REVERSAL' },
});
entry.index({ userId: 1, adjustmentId: 1 }, { unique: true, partialFilterExpression: { adjustmentId: { $type: 'string' } } });
entry.index({ rewardEventId: 1 }, { unique: true, partialFilterExpression: { rewardEventId: { $type: 'string' } } });

const positiveInteger = { type: Number, required: true, min: 1, validate: Number.isSafeInteger };

const payoutOption = new mongoose.Schema({
  _id: String,
  method: { type: String, enum: ['upi'], required: true },
  currency: { type: String, enum: currencies, required: true },
  cost: positiveInteger,
  amountPaise: { ...positiveInteger, min: 1000 },
  active: { type: Boolean, default: true },
});

const withdrawal = new mongoose.Schema({
  userId: { type: ObjectId, ref: 'User', required: true },
  optionId: { type: String, required: true },
  method: { type: String, enum: ['upi'], required: true },
  currency: { type: String, enum: currencies, required: true },
  cost: positiveInteger,
  amountPaise: positiveInteger,
  status: { type: String, enum: ['PENDING', 'PROCESSING', 'APPROVED', 'REJECTED', 'CANCELLED'], required: true },
  ledgerId: { type: ObjectId, ref: 'WalletTransaction', required: true },
  refundLedgerId: { type: ObjectId, ref: 'WalletTransaction' },
  rejectionReason: String,
  idempotencyKey: { type: String, required: true, select: false },
  requestFingerprint: { type: String, required: true, select: false },
  payoutKeyVersion: { type: String, select: false },
  encryptedDestination: { type: String, required: true, select: false },
  sandbox: {
    type: new mongoose.Schema({
      accountScope: { type: String, required: true },
      fundAccountId: { type: String, required: true },
      dispatch: { type: String, enum: ['AWAITING_REVIEW', 'READY', 'SUBMITTING', 'UNCERTAIN', 'TRACKING'], required: true },
      providerId: String,
      providerStatus: String,
    }, { _id: false }),
    select: false,
  },
}, { timestamps: true });
withdrawal.index({ userId: 1, idempotencyKey: 1 }, { unique: true });
withdrawal.index({ userId: 1, createdAt: -1, _id: -1 });
withdrawal.index({ createdAt: -1, _id: -1 });
withdrawal.index({ status: 1, createdAt: -1, _id: -1 });
withdrawal.index({ 'sandbox.providerId': 1 }, {
  unique: true, partialFilterExpression: { 'sandbox.providerId': { $type: 'string' } },
});

const withdrawalEvent = new mongoose.Schema({
  withdrawalId: { type: ObjectId, ref: 'Withdrawal', required: true },
  actor: { type: String, required: true },
  from: String,
  to: { type: String, required: true },
  reason: String,
}, { timestamps: { createdAt: true, updatedAt: false } });
withdrawalEvent.index({ withdrawalId: 1, createdAt: 1 });

const payoutNotice = new mongoose.Schema({
  _id: String,
  providerId: { type: String, required: true },
  bodyDigest: { type: String, required: true, unique: true },
}, { timestamps: { createdAt: true, updatedAt: false }, versionKey: false });

export const User = mongoose.model('User', user);
export const DemoBudget = mongoose.model('DemoBudget', demoBudget);
export const Wallet = mongoose.model('Wallet', wallet);
export const LoginSession = mongoose.model('LoginSession', loginSession);
export const RetiredWithdrawal = mongoose.model('RetiredWithdrawal', retiredWithdrawal);
export const RateBucket = mongoose.model('RateBucket', rateBucket);
export const Ledger = mongoose.model('WalletTransaction', entry);
export const PayoutOption = mongoose.model('PayoutOption', payoutOption);
export const Withdrawal = mongoose.model('Withdrawal', withdrawal);
export const WithdrawalEvent = mongoose.model('WithdrawalEvent', withdrawalEvent);
export const PayoutNotice = mongoose.model('PayoutNotice', payoutNotice);

export async function connectDatabase(uri) {
  await mongoose.connect(uri, { serverSelectionTimeoutMS: 8000, autoIndex: false });
  const topology = await mongoose.connection.db.admin().command({ hello: 1 });
  if (!topology.setName && topology.msg !== 'isdbgrid') {
    throw new Error('Use a MongoDB replica set or sharded cluster for wallet transactions.');
  }
  const models = [User, DemoBudget, Wallet, Ledger, PayoutOption, Withdrawal, WithdrawalEvent,
    LoginSession, RetiredWithdrawal, RateBucket, PayoutNotice];
  await Promise.all(models.map(model => model.init()));
  const duplicates = await Ledger.aggregate([
    { $match: { withdrawalId: { $type: 'objectId' }, source: 'WITHDRAWAL_REVERSAL' } },
    { $group: { _id: '$withdrawalId', count: { $sum: 1 } } },
    { $match: { count: { $gt: 1 } } },
    { $limit: 1 },
  ]);
  if (duplicates.length) throw Object.assign(new Error('Duplicate withdrawal refunds found.'), { code: 'DUPLICATE_REFUND_LEDGER' });
  console.info('Withdrawal refund index preflight passed.');
  await Promise.all(models.map(model => model.createIndexes()));
}
