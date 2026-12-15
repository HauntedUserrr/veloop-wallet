import mongoose from 'mongoose';
import { currencies, Ledger, Wallet, Withdrawal } from './models.js';

const nonnegativeInteger = value => Number.isSafeInteger(value) && value >= 0;

function matchesEntry(entries, withdrawal, type, expectedId) {
  return entries.length === 1 && entries[0].type === type &&
    String(entries[0]._id) === String(expectedId) &&
    entries[0].currency === withdrawal.currency && entries[0].amount === withdrawal.cost;
}

export function reconcileWallet(walletId) {
  return mongoose.connection.transaction(async session => {
    const wallet = await Wallet.findById(walletId).select('balances').session(session).lean();
    if (!wallet) return { found: false, consistent: false, issues: [{ code: 'WALLET_NOT_FOUND' }] };

    const totals = new Map(currencies.map(currency => [currency, 0n]));
    const linked = new Map();
    const issues = [];
    const rows = Ledger.find({ userId: walletId })
      .select('withdrawalId currency type amount balanceBefore balanceAfter source').session(session).lean().cursor();
    for await (const entry of rows) {
      const { currency, type, amount, balanceBefore, balanceAfter } = entry;
      if (!totals.has(currency) || !['CREDIT', 'DEBIT'].includes(type) ||
          !Number.isSafeInteger(amount) || amount <= 0) {
        issues.push({ code: 'INVALID_LEDGER_ENTRY', ledgerId: String(entry._id) });
      } else {
        const delta = BigInt(amount) * (type === 'CREDIT' ? 1n : -1n);
        totals.set(currency, totals.get(currency) + delta);
        if (!nonnegativeInteger(balanceBefore) || !nonnegativeInteger(balanceAfter) ||
            BigInt(balanceBefore) + delta !== BigInt(balanceAfter)) {
          issues.push({ code: 'INVALID_LEDGER_ARITHMETIC', ledgerId: String(entry._id) });
        }
      }
      if (entry.withdrawalId || ['WITHDRAWAL', 'WITHDRAWAL_REVERSAL'].includes(entry.source)) {
        if (!entry.withdrawalId || !['WITHDRAWAL', 'WITHDRAWAL_REVERSAL'].includes(entry.source)) {
          issues.push({ code: 'INVALID_WITHDRAWAL_LINK', ledgerId: String(entry._id) });
          continue;
        }
        const id = String(entry.withdrawalId);
        const entries = linked.get(id) ?? { debits: [], refunds: [] };
        (entry.source === 'WITHDRAWAL' ? entries.debits : entries.refunds).push(entry);
        linked.set(id, entries);
      }
    }

    for (const [currency, total] of totals) {
      const balance = wallet.balances?.[currency];
      if (!nonnegativeInteger(balance) || BigInt(balance) !== total) {
        issues.push({ code: 'BALANCE_MISMATCH', currency, balance: balance ?? null, ledgerTotal: String(total) });
      }
    }

    const withdrawals = Withdrawal.find({ userId: walletId })
      .select('currency cost status ledgerId refundLedgerId').session(session).lean().cursor();
    for await (const withdrawal of withdrawals) {
      const withdrawalId = String(withdrawal._id);
      const { debits, refunds } = linked.get(withdrawalId) ?? { debits: [], refunds: [] };
      linked.delete(withdrawalId);
      if (!matchesEntry(debits, withdrawal, 'DEBIT', withdrawal.ledgerId)) {
        issues.push({ code: 'WITHDRAWAL_DEBIT_MISMATCH', withdrawalId });
      }
      if (['CANCELLED', 'REJECTED'].includes(withdrawal.status)) {
        if (!matchesEntry(refunds, withdrawal, 'CREDIT', withdrawal.refundLedgerId)) {
          issues.push({ code: 'WITHDRAWAL_REFUND_MISMATCH', withdrawalId });
        }
      } else if (refunds.length || withdrawal.refundLedgerId) {
        issues.push({ code: 'UNEXPECTED_WITHDRAWAL_REFUND', withdrawalId });
      }
    }
    for (const withdrawalId of linked.keys()) {
      issues.push({ code: 'ORPHAN_WITHDRAWAL_LEDGER', withdrawalId });
    }
    return { found: true, consistent: issues.length === 0, issues };
  }, { readConcern: { level: 'snapshot' }, writeConcern: { w: 'majority' } });
}
