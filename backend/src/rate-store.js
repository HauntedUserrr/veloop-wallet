import { createHash } from 'node:crypto';
import { RateBucket } from './models.js';

export class MongoRateStore {
  constructor(prefix) {
    this.prefix = prefix;
  }

  init({ windowMs }) {
    this.windowMs = windowMs;
  }

  current(key) {
    const resetTime = new Date((Math.floor(Date.now() / this.windowMs) + 1) * this.windowMs);
    const digest = createHash('sha256').update(key).digest('hex');
    return { id: [this.prefix, resetTime.getTime(), digest].join(':'), resetTime };
  }

  async increment(key) {
    const { id, resetTime } = this.current(key);
    const update = { $inc: { total: 1 }, $setOnInsert: { expiresAt: resetTime } };
    const options = { returnDocument: 'after', upsert: true, setDefaultsOnInsert: false };
    let bucket;
    try {
      bucket = await RateBucket.findOneAndUpdate({ _id: id }, update, options);
    } catch (error) {
      if (error.code !== 11000) throw error;
      bucket = await RateBucket.findOneAndUpdate({ _id: id }, { $inc: { total: 1 } }, { returnDocument: 'after' });
    }
    return { totalHits: bucket.total, resetTime };
  }

  async decrement(key) {
    await RateBucket.updateOne({ _id: this.current(key).id, total: { $gt: 0 } }, { $inc: { total: -1 } });
  }

  async resetKey(key) {
    await RateBucket.deleteOne({ _id: this.current(key).id });
  }
}
