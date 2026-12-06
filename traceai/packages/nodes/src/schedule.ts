import { CronExpressionParser } from 'cron-parser';
import { z } from 'zod';

export function nextCronFire(cron: string, timezone: string, after: Date): Date {
  if (cron.trim().split(/\s+/).length !== 5) {
    throw new Error('A cron expression must contain five fields.');
  }
  return CronExpressionParser.parse(cron, {
    currentDate: after,
    tz: timezone,
    hashSeed: cron,
  })
    .next()
    .toDate();
}

export const scheduleConfig = z
  .object({
    cron: z
      .string()
      .trim()
      .min(1)
      .max(100)
      .default('0 9 * * *')
      .describe('Five cron fields: minute, hour, day of month, month, and day of week.'),
    timezone: z
      .string()
      .trim()
      .max(100)
      .default('UTC')
      .describe('IANA time zone, such as Asia/Kolkata or America/New_York.'),
    enabled: z.boolean().default(true).describe('Run this schedule after publishing.'),
  })
  .superRefine(({ cron, timezone }, context) => {
    try {
      if (!/^[a-z]/i.test(timezone)) throw new Error('Expected an IANA time zone.');
      new Intl.DateTimeFormat('en', { timeZone: timezone });
    } catch {
      context.addIssue({
        code: 'custom',
        path: ['timezone'],
        message: 'Use a valid IANA time zone.',
      });
      return;
    }
    try {
      nextCronFire(cron, timezone, new Date());
    } catch {
      context.addIssue({
        code: 'custom',
        path: ['cron'],
        message: 'Use a valid five-field cron expression with a future occurrence.',
      });
    }
  });
