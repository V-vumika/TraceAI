import { z } from 'zod';

export const evalScorersSchema = z.array(z.strictObject({
  type: z.string().trim().min(1).max(64),
  config: z.record(z.string(), z.unknown()).default({}),
})).max(20);
