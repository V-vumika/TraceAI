import { randomUUID } from 'node:crypto';
import { alertEvents, alertRules, alertSlackDeliveries, client, db, type RunTransaction } from '@traceai/db';
import { eq, sql } from 'drizzle-orm';
import { afterAll, expect, it, vi } from 'vitest';
import { deliverSlackAlertsOnce } from './slack-alerts';
import { SlackDeliveryError, type SendSlackAlert } from './slack-webhook';

const minute = (offset: number) => new Date(Date.UTC(2026, 11, 17, 12, offset));
const details = {
  name: 'High error rate', metric: 'error_rate', operator: '>', threshold: '0.10',
  windowMinutes: 15, workflowId: null, value: '0.25',
} as const;

async function fixture(tx: RunTransaction) {
  await tx.execute(sql`CREATE TEMP TABLE alert_rules (LIKE public.alert_rules INCLUDING ALL) ON COMMIT DROP`);
  await tx.execute(sql`CREATE TEMP TABLE alert_events (LIKE public.alert_events INCLUDING ALL) ON COMMIT DROP`);
  await tx.execute(sql`CREATE TEMP TABLE alert_slack_deliveries (LIKE public.alert_slack_deliveries INCLUDING ALL) ON COMMIT DROP`);
  const ruleId = randomUUID();
  const credentialId = randomUUID();
  await tx.insert(alertRules).values({
    id: ruleId, workspaceId: randomUUID(), name: details.name, metric: details.metric,
    operator: details.operator, threshold: details.threshold, windowMinutes: details.windowMinutes,
    cooldownMinutes: 10, channels: [{ type: 'slack', webhookCredentialId: credentialId }],
  });

  async function fire(at: Date) {
    const eventId = randomUUID();
    await tx.insert(alertEvents).values({ id: eventId, ruleId, status: 'firing', value: details.value, firedAt: at });
    await tx.insert(alertSlackDeliveries).values({ eventId, credentialId, details, availableAt: at });
    return eventId;
  }

  async function resolve(eventId: string, at: Date) {
    await tx.update(alertEvents).set({ status: 'resolved', resolvedAt: at }).where(eq(alertEvents.id, eventId));
    await tx.update(alertSlackDeliveries).set({
      details: { ...details, value: '0.05' },
      availableAt: sql`CASE
        WHEN ${alertSlackDeliveries.leaseId} IS NOT NULL THEN ${alertSlackDeliveries.availableAt}
        WHEN ${alertSlackDeliveries.firingSentAt} IS NOT NULL THEN ${at.toISOString()}::timestamptz
        ELSE NULL END`,
    }).where(eq(alertSlackDeliveries.eventId, eventId));
  }

  return { fire, resolve };
}

afterAll(() => client.end());

it('sends once per breach, delivers recovery during cooldown, and defers a new firing alert', async () => {
  await db.transaction(async (tx) => {
    const { fire, resolve } = await fixture(tx);
    const send = vi.fn<SendSlackAlert>().mockResolvedValue(undefined);
    const run = (at: Date) => deliverSlackAlertsOnce(send, new AbortController().signal, tx, () => at);
    const first = await fire(minute(0));
    await run(minute(0));
    await run(minute(0));
    expect(send).toHaveBeenCalledTimes(1);
    await resolve(first, minute(1));
    await run(minute(1));
    expect(send.mock.calls.map(([alert]) => [alert.status, alert.details.value])).toEqual([
      ['firing', '0.25'], ['resolved', '0.05'],
    ]);
    const second = await fire(minute(2));
    await run(minute(2));
    expect(send).toHaveBeenCalledTimes(2);
    const pending = await tx.select().from(alertSlackDeliveries).where(eq(alertSlackDeliveries.eventId, second));
    expect(pending).toMatchObject([{ availableAt: minute(10), firingSentAt: null }]);
    await run(minute(10));
    expect(send).toHaveBeenCalledTimes(3);
    const firstEvent = await tx.select().from(alertEvents).where(eq(alertEvents.id, first));
    expect(firstEvent[0]?.notified).toEqual([
      expect.objectContaining({ type: 'slack', status: 'firing', sentAt: minute(0).toISOString() }),
      expect.objectContaining({ type: 'slack', status: 'resolved', sentAt: minute(1).toISOString() }),
    ]);
  });
});

it('skips a cooled-down breach that recovered before firing was delivered', async () => {
  await db.transaction(async (tx) => {
    const { fire, resolve } = await fixture(tx);
    const send = vi.fn<SendSlackAlert>().mockResolvedValue(undefined);
    const run = (at: Date) => deliverSlackAlertsOnce(send, new AbortController().signal, tx, () => at);
    const first = await fire(minute(0));
    await run(minute(0));
    await resolve(first, minute(1));
    await run(minute(1));
    const second = await fire(minute(2));
    await run(minute(2));
    await resolve(second, minute(3));
    await run(minute(10));
    expect(send).toHaveBeenCalledTimes(2);
    const secondEvent = await tx.select().from(alertEvents).where(eq(alertEvents.id, second));
    expect(secondEvent[0]?.notified).toEqual([]);
  });
});

it('resumes after a rate limit and records a recovery that raced with the firing POST', async () => {
  await db.transaction(async (tx) => {
    const { fire, resolve } = await fixture(tx);
    const id = await fire(minute(0));
    const send = vi.fn<SendSlackAlert>()
      .mockRejectedValueOnce(new SlackDeliveryError('Slack rate-limited the webhook.', true, 60_000))
      .mockImplementationOnce(async () => resolve(id, minute(1)))
      .mockResolvedValue(undefined);
    const run = (at: Date) => deliverSlackAlertsOnce(send, new AbortController().signal, tx, () => at);
    const warning = vi.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      await run(minute(0));
      await run(new Date(minute(1).getTime() - 1));
      expect(send).toHaveBeenCalledTimes(1);
      await run(minute(1));
      expect(send.mock.calls.map(([alert]) => [alert.status, alert.details.value])).toEqual([
        ['firing', '0.25'], ['firing', '0.25'], ['resolved', '0.05'],
      ]);
      const [row] = await tx.select().from(alertSlackDeliveries).where(eq(alertSlackDeliveries.eventId, id));
      expect(row).toMatchObject({ availableAt: null, leaseId: null, firingSentAt: minute(1), resolvedSentAt: minute(1) });
    } finally {
      warning.mockRestore();
    }
  });
});
