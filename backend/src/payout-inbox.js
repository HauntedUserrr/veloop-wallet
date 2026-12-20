import { createHash } from 'node:crypto';
import { PayoutNotice } from './models.js';
import { PayoutError } from './payout.js';
import { verifyRazorpayPayoutNotice } from './razorpay-sandbox.js';

export function createSandboxPayoutInbox({ webhookSecret, merchantId }) {
  if (typeof webhookSecret !== 'string' || webhookSecret.length < 32 ||
      !/^acc_[a-zA-Z0-9]+$/.test(merchantId ?? '')) {
    throw new Error('Configure a test merchant ID and a webhook secret of at least 32 characters.');
  }
  return async message => {
    let event;
    try {
      event = verifyRazorpayPayoutNotice({ ...message, webhookSecret, merchantId });
    } catch {
      throw new PayoutError(400, 'INVALID_PAYOUT_NOTICE', 'The sandbox payout notice could not be verified.');
    }

    const bodyDigest = createHash('sha256').update(message.rawBody).digest('hex');
    try {
      await new PayoutNotice({ _id: event.eventId, providerId: event.providerId, bodyDigest }).save({ w: 'majority' });
    } catch (error) {
      if (error.code !== 11000) throw error;
      const matchingId = await PayoutNotice.findById(event.eventId).select('bodyDigest').readConcern('majority').lean();
      if (matchingId && matchingId.bodyDigest !== bodyDigest) {
        throw new PayoutError(409, 'PAYOUT_NOTICE_CONFLICT', 'The sandbox event ID was already recorded with a different body.');
      }
      if (!matchingId && !await PayoutNotice.exists({ bodyDigest }).readConcern('majority')) throw error;
    }
  };
}
