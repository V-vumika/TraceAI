import { randomUUID } from 'node:crypto';
import { alertEvents, alertRules, alertSlackDeliveries, client, db } from '@traceai/db';
import { asc, eq, sql } from 'drizzle-orm';
import { afterAll, expect, it, vi } from 'vitest';
import type { ReadAlertMetric } from './alert-metrics';
import { evaluateAlertsOnce } from './alerts';

type TestDatabase = Pick<typeof db, 'execute' | 'insert' | 'select' | 'update' | 'transaction'>;

const tick = (minute: number, seconds = 5) => new Date(Date.UTC(2026, 11, 17, 12, minute, seconds));

async function alertFixture(tx: TestDatabase) {
  await tx.execute(sql`CREATE TEMP TABLE alert_rules (LIKE public.alert_rules INCLUDING ALL) ON COMMIT DROP`);
  await tx.execute(sql`CREATE TEMP TABLE alert_events (LIKE public.alert_events INCLUDING ALL) ON COMMIT DROP`);
  await tx.execute(sql`CREATE TEMP TABLE alert_slack_deliveries (LIKE public.alert_slack_deliveries INCLUDING ALL) ON COMMIT DROP`);
}

async function insertRule(tx: TestDatabase, enabled = true) {
  const id = randomUUID();
  await tx.insert(alertRules).values({
    id,
    workspaceId: randomUUID(),
    name: 'Error rate',
    metric: 'error_rate',
    operator: '>=',
    threshold: '0.1',
    windowMinutes: 15,
    enabled,
  });
  return id;
}

afterAll(() => client.end());

it('records one firing event per breach, resolves it, and returns to ok', async () => {
  await db.transaction(async (tx) => {
    await alertFixture(tx);
    const ruleId = await insertRule(tx);
    const webhookCredentialId = randomUUID();
    const slack = { type: 'slack', webhookCredentialId } as const;
    await tx.update(alertRules).set({ channels: [slack, slack] }).where(eq(alertRules.id, ruleId));
    const signal = new AbortController().signal;
    const readState = async () => (await tx.select().from(alertRules))[0]?.state;
    const observe = (value: number | null, minute: number) =>
      evaluateAlertsOnce(async () => value, signal, tick(minute), tx);

    await observe(0.05, 0);
    expect(await readState()).toBe('ok');
    await observe(0.1, 1);
    await observe(0.25, 2);
    await observe(null, 3);
    expect(await readState()).toBe('firing');
    expect(await tx.select().from(alertEvents)).toMatchObject([
      { ruleId, status: 'firing', value: '0.1', firedAt: tick(1, 0), resolvedAt: null },
    ]);
    expect(await tx.select().from(alertSlackDeliveries)).toMatchObject([
      { credentialId: webhookCredentialId, details: { value: '0.1' }, availableAt: tick(1, 0) },
    ]);
    await tx.update(alertSlackDeliveries).set({ firingSentAt: tick(3, 0), availableAt: null });

    await observe(0.02, 4);
    expect(await readState()).toBe('resolved');
    expect(await tx.select().from(alertEvents)).toMatchObject([
      { ruleId, status: 'resolved', value: '0.1', resolvedAt: tick(4, 0) },
    ]);
    expect(await tx.select().from(alertSlackDeliveries)).toMatchObject([
      { credentialId: webhookCredentialId, details: { value: '0.02' }, availableAt: tick(4, 0) },
    ]);
    await observe(0.04, 5);
    expect(await readState()).toBe('ok');
    await observe(0.2, 6);
    expect(await tx.select().from(alertEvents).orderBy(asc(alertEvents.firedAt))).toMatchObject([
      { status: 'resolved', firedAt: tick(1, 0) },
      { status: 'firing', firedAt: tick(6, 0), resolvedAt: null },
    ]);
  });
});

it('skips disabled rules and continues after a rule fails to read metrics', async () => {
  await db.transaction(async (tx) => {
    await alertFixture(tx);
    const failing = await insertRule(tx);
    const enabled = await insertRule(tx);
    const disabled = await insertRule(tx, false);
    const rules = await tx.select().from(alertRules);
    const failingWorkspace = rules.find((rule) => rule.id === failing)?.workspaceId;
    const read = vi.fn<ReadAlertMetric>(async ({ workspaceId }) => {
      if (workspaceId === failingWorkspace) throw new Error('ClickHouse unavailable');
      return 0.5;
    });
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      await evaluateAlertsOnce(read, new AbortController().signal, tick(0), tx);
      expect(read).toHaveBeenCalledTimes(2);
      expect(read.mock.calls.map(([rule]) => rule.workspaceId)).not.toContain(
        rules.find((rule) => rule.id === disabled)?.workspaceId,
      );
      expect(warn).toHaveBeenCalledOnce();
      expect(await tx.select().from(alertEvents)).toMatchObject([{ ruleId: enabled, status: 'firing' }]);
      const failed = (await tx.select().from(alertRules).where(eq(alertRules.id, failing)))[0];
      expect(failed).toMatchObject({ state: 'ok', lastEvaluatedAt: null });
    } finally {
      warn.mockRestore();
    }
  });
});

it('ignores stale results after rule edits, newer evaluations, or leadership loss', async () => {
  await db.transaction(async (tx) => {
    await alertFixture(tx);
    const ruleId = await insertRule(tx);
    const leadership = new AbortController();
    await evaluateAlertsOnce(async () => {
      await tx.update(alertRules).set({ threshold: '0.9' }).where(eq(alertRules.id, ruleId));
      return 0.5;
    }, leadership.signal, tick(0), tx);
    expect(await tx.select().from(alertRules)).toMatchObject([{ state: 'ok', lastEvaluatedAt: null }]);

    await evaluateAlertsOnce(async () => {
      await evaluateAlertsOnce(async () => 0.05, leadership.signal, tick(2), tx);
      return 1;
    }, leadership.signal, tick(1), tx);
    expect(await tx.select().from(alertRules)).toMatchObject([{ state: 'ok', lastEvaluatedAt: tick(2, 0) }]);
    const duplicate = vi.fn<ReadAlertMetric>().mockResolvedValue(1);
    await evaluateAlertsOnce(duplicate, leadership.signal, tick(2, 55), tx);
    expect(duplicate).not.toHaveBeenCalled();
    await expect(evaluateAlertsOnce(async () => {
      leadership.abort();
      return 1;
    }, leadership.signal, tick(3), tx)).rejects.toThrow();
    expect(await tx.select().from(alertEvents)).toEqual([]);
    expect(await tx.select().from(alertRules)).toMatchObject([{ state: 'ok', lastEvaluatedAt: tick(2, 0) }]);
  });
});
