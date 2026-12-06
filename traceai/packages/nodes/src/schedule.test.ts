import { expect, it } from 'vitest';
import { z } from 'zod';
import { nextCronFire, scheduleConfig } from './schedule';

it('exposes the three schedule settings to the editor config form', () => {
  expect(z.toJSONSchema(scheduleConfig)).toMatchObject({
    properties: {
      cron: { type: 'string', default: '0 9 * * *' },
      timezone: { type: 'string', default: 'UTC' },
      enabled: { type: 'boolean', default: true },
    },
  });
});

it.each([
  ['Asia/Kolkata', '2026-03-08T03:29:00Z', '2026-03-08T03:30:00.000Z'],
  ['America/New_York', '2026-03-07T14:00:00Z', '2026-03-08T13:00:00.000Z'],
  ['America/New_York', '2026-10-31T13:00:00Z', '2026-11-01T14:00:00.000Z'],
])('schedules 9 AM in %s after %s', (timezone, after, expected) => {
  expect(nextCronFire('0 9 * * *', timezone, new Date(after)).toISOString()).toBe(expected);
});

it('moves a skipped spring occurrence forward by the daylight-saving gap', () => {
  const after = new Date('2026-03-08T06:00:00Z');
  expect(nextCronFire('30 2 * * *', 'America/New_York', after).toISOString()).toBe(
    '2026-03-08T07:30:00.000Z',
  );
});

it.each([
  [{ cron: '0 30 * * *' }, 'cron'],
  [{ cron: '0 0 9 * * *' }, 'cron'],
  [{ timezone: 'Invalid/Zone' }, 'timezone'],
  [{ timezone: '+05:30' }, 'timezone'],
])('rejects invalid schedule configuration %j', (config, field) => {
  const result = scheduleConfig.safeParse(config);
  expect(result.error?.issues).toContainEqual(expect.objectContaining({ path: [field] }));
});
