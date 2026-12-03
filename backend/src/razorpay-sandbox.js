const payoutEndpoint = 'https://api.razorpay.com/v1/payouts';
const payoutStatuses = new Set([
  'queued', 'pending', 'rejected', 'processing', 'processed', 'cancelled', 'reversed', 'failed',
]);

export function razorpayTestPayouts({ keyId, keySecret, accountNumber, fetchImpl = globalThis.fetch }) {
  if (!/^rzp_test_[a-zA-Z0-9]+$/.test(keyId ?? '') || typeof keySecret !== 'string' || !keySecret.trim() ||
      typeof accountNumber !== 'string' || !/^\d{6,32}$/.test(accountNumber)) {
    throw new Error('RazorpayX test credentials and test account identifier are required.');
  }
  const authorization = 'Basic ' + Buffer.from(keyId + ':' + keySecret).toString('base64');

  return {
    async submit({ withdrawalId, fundAccountId, amountPaise }) {
      if (!/^[a-f0-9]{24}$/.test(withdrawalId ?? '') || !/^fa_[a-zA-Z0-9]+$/.test(fundAccountId ?? '') ||
          !Number.isSafeInteger(amountPaise) || amountPaise < 100) {
        throw new Error('Provide a withdrawal ID, a test VPA fund account, and whole paise.');
      }

      let result;
      try {
        const response = await fetchImpl(payoutEndpoint, {
          method: 'POST',
          redirect: 'error',
          signal: AbortSignal.timeout(10_000),
          headers: {
            Authorization: authorization,
            'Content-Type': 'application/json',
            'X-Payout-Idempotency': withdrawalId,
          },
          body: JSON.stringify({
            account_number: accountNumber,
            fund_account_id: fundAccountId,
            currency: 'INR',
            mode: 'UPI',
            purpose: 'payout',
            queue_if_low_balance: false,
            reference_id: withdrawalId,
            amount: amountPaise,
          }),
        });
        if (!response.ok) throw new Error();
        result = await response.json();
      } catch {
        throw new Error('RazorpayX test payout result could not be confirmed. Reconcile before taking any ledger action.');
      }

      if (!/^pout_[a-zA-Z0-9]+$/.test(result?.id ?? '') || !payoutStatuses.has(result.status) ||
          result.reference_id !== withdrawalId || result.amount !== amountPaise ||
          result.currency !== 'INR' || result.fund_account_id !== fundAccountId) {
        throw new Error('RazorpayX test payout response did not match the request.');
      }
      return { providerId: result.id, status: result.status };
    },
  };
}
