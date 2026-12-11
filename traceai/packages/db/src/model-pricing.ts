import { db } from './client';
import { modelPricing } from './schema';

export function readModelPricing() {
  return db.select().from(modelPricing);
}
