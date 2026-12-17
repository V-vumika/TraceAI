import { setTimeout as delay } from 'node:timers/promises';
import { alertEvents, alertRules, alertSlackDeliveries, db, type RunTransaction, type SlackAlertDetails } from '@traceai/db';
import { and, eq, gt, inArray, isNull, lt, or, sql } from 'drizzle-orm';
import { minuteMs, type ReadAlertMetric } from './alert-metrics';

type AlertRule = typeof alertRules.$inferSelect;
type AlertDatabase = Pick<typeof db, 'select' | 'transaction'>;

const batchSize = 100;
const comparisons: Record<AlertRule['operator'], (value: number, threshold: number) => boolean> = {
  '>': (value, threshold) => value > threshold,
  '>=': (value, threshold) => value >= threshold,
  '<': (value, threshold) => value < threshold,
  '<=': (value, threshold) => value <= threshold,
  '=': (value, threshold) => value === threshold,
};

function nextState(rule: AlertRule, value: number | null): AlertRule['state'] {
  if (value === null) return rule.state;
  if (comparisons[rule.operator](value, Number(rule.threshold))) return 'firing';
  return rule.state === 'firing' ? 'resolved' : 'ok';
}

function notificationDetails(rule: AlertRule, value: number): SlackAlertDetails {
  const { name, metric, operator, threshold, windowMinutes, workflowId } = rule;
  return { name, metric, operator, threshold, windowMinutes, workflowId, value: String(value) };
}

async function recordBreach(tx: RunTransaction, rule: AlertRule, observedAt: Date, value: number) {
  const details = notificationDetails(rule, value);
  const [event] = await tx.insert(alertEvents).values({
    ruleId: rule.id, status: 'firing', value: details.value, firedAt: observedAt,
  }).returning({ id: alertEvents.id });
  if (!event) throw new Error('Alert event insert returned no row.');
  const credentialIds = new Set(rule.channels.flatMap((channel) =>
    channel.type === 'slack' ? [channel.webhookCredentialId] : []));
  if (credentialIds.size > 0) {
    await tx.insert(alertSlackDeliveries).values([...credentialIds].map((credentialId) => ({
      eventId: event.id, credentialId, details, availableAt: observedAt,
    })));
  }
}

async function recordRecovery(tx: RunTransaction, rule: AlertRule, observedAt: Date, value: number) {
  const events = await tx.update(alertEvents).set({ status: 'resolved', resolvedAt: observedAt })
    .where(and(eq(alertEvents.ruleId, rule.id), eq(alertEvents.status, 'firing')))
    .returning({ id: alertEvents.id });
  if (events.length === 0) return;
  await tx.update(alertSlackDeliveries).set({
    details: notificationDetails(rule, value),
    // Keep an active claim intact so a firing POST already under way can finish.
    availableAt: sql`CASE
      WHEN ${alertSlackDeliveries.leaseId} IS NOT NULL THEN ${alertSlackDeliveries.availableAt}
      WHEN ${alertSlackDeliveries.firingSentAt} IS NOT NULL THEN ${observedAt.toISOString()}::timestamptz
      ELSE NULL END`,
  }).where(inArray(alertSlackDeliveries.eventId, events.map(({ id }) => id)));
}

async function recordEvaluation(
  database: AlertDatabase, rule: AlertRule, windowEnd: Date, value: number | null, signal: AbortSignal,
) {
  await database.transaction(async (tx) => {
    signal.throwIfAborted();
    const [current] = await tx.select().from(alertRules).where(eq(alertRules.id, rule.id)).for('update');
    signal.throwIfAborted();
    // ClickHouse runs outside the lock. Recheck edits and competing evaluations before writing.
    if (
      !current?.enabled ||
      (current.lastEvaluatedAt && current.lastEvaluatedAt >= windowEnd) ||
      current.updatedAt.getTime() !== rule.updatedAt.getTime() ||
      current.workspaceId !== rule.workspaceId ||
      current.workflowId !== rule.workflowId ||
      current.metric !== rule.metric ||
      current.operator !== rule.operator ||
      current.threshold !== rule.threshold ||
      current.windowMinutes !== rule.windowMinutes
    ) return;

    const state = nextState(current, value);
    if (state === 'firing' && current.state !== 'firing' && value !== null) {
      await recordBreach(tx, current, windowEnd, value);
    } else if (state === 'resolved' && current.state === 'firing' && value !== null) {
      await recordRecovery(tx, current, windowEnd, value);
    }
    await tx.update(alertRules).set({ state, lastEvaluatedAt: windowEnd }).where(eq(alertRules.id, current.id));
    signal.throwIfAborted();
  });
}

export async function evaluateAlertsOnce(
  readMetric: ReadAlertMetric,
  signal: AbortSignal,
  now = new Date(),
  database: AlertDatabase = db,
) {
  const windowEnd = new Date(Math.floor(now.getTime() / minuteMs) * minuteMs);
  let after: string | undefined;
  while (!signal.aborted) {
    const rules: AlertRule[] = await database.select().from(alertRules).where(and(
      eq(alertRules.enabled, true),
      or(isNull(alertRules.lastEvaluatedAt), lt(alertRules.lastEvaluatedAt, windowEnd)),
      after ? gt(alertRules.id, after) : undefined,
    )).orderBy(alertRules.id).limit(batchSize);
    for (const rule of rules) {
      signal.throwIfAborted();
      try {
        const value = await readMetric(rule, windowEnd, signal);
        signal.throwIfAborted();
        await recordEvaluation(database, rule, windowEnd, value, signal);
      } catch (error) {
        signal.throwIfAborted();
        console.warn('Scheduler could not evaluate alert rule', rule.id, error);
      }
    }
    if (rules.length < batchSize) return;
    after = rules.at(-1)?.id;
  }
}

export async function runAlertEvaluator(readMetric: ReadAlertMetric, signal: AbortSignal) {
  while (!signal.aborted) {
    const nextPass = performance.now() + minuteMs;
    try {
      await evaluateAlertsOnce(readMetric, signal);
    } catch (error) {
      if (!signal.aborted) console.warn('Scheduler alert evaluation pass failed', error);
    }
    try {
      await delay(Math.max(0, nextPass - performance.now()), undefined, { signal });
    } catch (error) {
      if (!signal.aborted) throw error;
    }
  }
}
