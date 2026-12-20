import { createHmac, timingSafeEqual } from 'node:crypto';

const payoutEndpoint = 'https://api.razorpay.com/v1/payouts';
const payoutStatuses = new Set([
  'queued', 'scheduled', 'pending', 'rejected', 'processing', 'processed', 'cancelled', 'reversed', 'failed',
]);

function matchedPayout(result, { withdrawalId, fundAccountId, amountPaise, providerId }) {
  if (!/^pout_[a-zA-Z0-9]+$/.test(result?.id ?? '') || !payoutStatuses.has(result.status) ||
      result.reference_id !== withdrawalId || result.amount !== amountPaise ||
      result.currency !== 'INR' || result.fund_account_id !== fundAccountId ||
      (providerId && result.id !== providerId)) {
    throw new Error('RazorpayX test payout response did not match the request.');
  }
  return { providerId: result.id, status: result.status };
}

export function verifyRazorpayPayoutNotice({ rawBody, signature, eventId, webhookSecret, merchantId }) {
  if (!Buffer.isBuffer(rawBody) || !/^[a-f\d]{64}$/i.test(signature ?? '') ||
      !/^[A-Za-z0-9_-]{1,128}$/.test(eventId ?? '') || typeof webhookSecret !== 'string' || !webhookSecret) {
    throw new Error('Invalid RazorpayX webhook envelope.');
  }
  const digest = createHmac('sha256', webhookSecret).update(rawBody).digest();
  if (!timingSafeEqual(digest, Buffer.from(signature, 'hex'))) throw new Error('Invalid RazorpayX webhook signature.');
  const event = JSON.parse(rawBody.toString('utf8'));
  const payout = event?.payload?.payout?.entity;
  if ((merchantId && event?.account_id !== merchantId) ||
      !/^payout\.[a-z_]+$/.test(event?.event ?? '') || !/^pout_[a-zA-Z0-9]+$/.test(payout?.id ?? '')) {
    throw new Error('Invalid RazorpayX payout notice.');
  }
  return { eventId, providerId: payout.id };
}

export function razorpayTestPayouts({ keyId, keySecret, accountNumber, fetchImpl = globalThis.fetch }) {
  if (!/^rzp_test_[a-zA-Z0-9]+$/.test(keyId ?? '') || typeof keySecret !== 'string' || !keySecret.trim() ||
      typeof accountNumber !== 'string' || !/^\d{6,32}$/.test(accountNumber)) {
    throw new Error('RazorpayX test credentials and test account identifier are required.');
  }
  const authorization = 'Basic ' + Buffer.from(keyId + ':' + keySecret).toString('base64');

  return {
    async verifyFundAccount(fundAccountId, upiId) {
      if (!/^fa_[a-zA-Z0-9]+$/.test(fundAccountId ?? '') || typeof upiId !== 'string' || !upiId) {
        throw new Error('Provide a test VPA fund account and UPI address.');
      }
      const response = await fetchImpl('https://api.razorpay.com/v1/fund_accounts/' + fundAccountId, {
        redirect: 'error', signal: AbortSignal.timeout(10_000), headers: { Authorization: authorization },
      });
      if (!response.ok) throw new Error('RazorpayX test beneficiary could not be confirmed.');
      const account = await response.json();
      if (account?.id !== fundAccountId || account.account_type !== 'vpa' || account.active !== true ||
          account.vpa?.address?.toLowerCase() !== upiId) {
        throw Object.assign(new Error('RazorpayX test fund account did not match the active withdrawal beneficiary.'),
          { code: 'STAGING_BENEFICIARY_MISMATCH' });
      }
    },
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

      return matchedPayout(result, { withdrawalId, fundAccountId, amountPaise });
    },
    async fetchStatus({ providerId, withdrawalId, fundAccountId, amountPaise }) {
      if (!/^pout_[a-zA-Z0-9]+$/.test(providerId ?? '')) throw new Error('Provide a valid RazorpayX payout ID.');
      const response = await fetchImpl(payoutEndpoint + '/' + providerId, {
        redirect: 'error', signal: AbortSignal.timeout(10_000), headers: { Authorization: authorization },
      });
      if (!response.ok) throw new Error('RazorpayX test payout status could not be confirmed.');
      return matchedPayout(await response.json(), { providerId, withdrawalId, fundAccountId, amountPaise });
    },
  };
}
