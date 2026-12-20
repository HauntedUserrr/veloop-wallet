import mongoose from 'mongoose';
import { connectDatabase } from '../backend/src/models.js';
import { stagingPayoutsFromEnv } from '../backend/src/staging-payout.js';

const env = process.env;
const [action, reference, providerId, ...extra] = process.argv.slice(2);

try {
  const service = stagingPayoutsFromEnv(env);
  if (!service || !reference || !['queue', 'dispatch', 'reconcile'].includes(action) ||
      (providerId && action !== 'reconcile') || extra.length ||
      (action === 'queue' && !env.STAGING_TEST_UPI_ID)) {
    throw new Error('Use an isolated staging database and the documented queue, dispatch, or reconcile arguments.');
  }
  await connectDatabase(env.STAGING_PAYOUT_MONGO_URI);
  const result = action === 'queue' ? await service.queue(reference, env.STAGING_TEST_UPI_ID)
    : action === 'dispatch' ? await service.dispatch(reference) : await service.reconcile(reference, providerId);
  console.log(JSON.stringify(result, null, 2));
} catch (error) {
  console.error(error.code ?? error.name);
  if (error.name === 'Error' && error.message.startsWith('Use an isolated')) {
    console.error('See the staging payout runbook for the required environment settings and arguments.');
  }
  process.exitCode = 1;
} finally {
  await mongoose.disconnect();
}
