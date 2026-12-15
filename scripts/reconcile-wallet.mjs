import mongoose from 'mongoose';
import { reconcileWallet } from '../backend/src/ledger-reconciliation.js';

const [walletId, ...extra] = process.argv.slice(2);
const uri = process.env.RECONCILIATION_MONGO_URI;
if (!uri || !mongoose.isObjectIdOrHexString(walletId) || extra.length) {
  console.error('Set RECONCILIATION_MONGO_URI and run npm run reconcile:wallet -- <wallet-id>.');
  process.exitCode = 2;
} else {
  try {
    await mongoose.connect(uri, { serverSelectionTimeoutMS: 8000, autoIndex: false, autoCreate: false });
    const report = await reconcileWallet(walletId);
    console.log(JSON.stringify(report, null, 2));
    if (!report.consistent) process.exitCode = 1;
  } catch (error) {
    console.error('Wallet reconciliation could not complete.', error.name);
    process.exitCode = 2;
  } finally {
    await mongoose.disconnect();
  }
}
