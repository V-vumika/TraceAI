import { randomUUID } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import { alertEvents, alertRules, alertSlackDeliveries, db } from '@traceai/db';
import { and, desc, eq, gt, isNotNull, lte, sql } from 'drizzle-orm';
import { SlackDeliveryError, type SendSlackAlert, type SlackAlert } from './slack-webhook';

type DeliveryDatabase = Pick<typeof db, 'select' | 'transaction'>;
type DeliveryKey = Pick<typeof alertSlackDeliveries.$inferSelect, 'eventId' | 'credentialId'>;
type ClaimedDelivery = DeliveryKey & {
  ruleId: string;
  leaseId: string;
  attempt: number;
  alert: SlackAlert;
};

const pollMs = 5_000;
const leaseMs = 45_000;
const batchSize = 20;

function deliveryKey({ eventId, credentialId }: DeliveryKey) {
  return and(eq(alertSlackDeliveries.eventId, eventId), eq(alertSlackDeliveries.credentialId, credentialId));
}

async function claimDelivery(database: DeliveryDatabase, now: Date): Promise<ClaimedDelivery | null | undefined> {
  const [candidate] = await database.select({
    eventId: alertSlackDeliveries.eventId,
    credentialId: alertSlackDeliveries.credentialId,
    ruleId: alertEvents.ruleId,
  }).from(alertSlackDeliveries)
    .innerJoin(alertEvents, eq(alertEvents.id, alertSlackDeliveries.eventId))
    .where(lte(alertSlackDeliveries.availableAt, now))
    .orderBy(alertSlackDeliveries.availableAt, alertSlackDeliveries.eventId, alertSlackDeliveries.credentialId)
    .limit(1);
  if (!candidate) return undefined;

  return database.transaction(async (tx) => {
    // Take the same rule lock as the evaluator before checking or changing delivery state.
    const [rule] = await tx.select().from(alertRules).where(eq(alertRules.id, candidate.ruleId)).for('update');
    if (!rule) return null;
    const key = deliveryKey(candidate);
    const [row] = await tx.select({ delivery: alertSlackDeliveries, event: alertEvents })
      .from(alertSlackDeliveries)
      .innerJoin(alertEvents, eq(alertEvents.id, alertSlackDeliveries.eventId))
      .where(and(key, lte(alertSlackDeliveries.availableAt, now)));
    if (!row) return null;

    const { delivery, event } = row;
    const status = event.resolvedAt ? 'resolved' : 'firing';
    const configured = rule.channels.some((channel) =>
      channel.type === 'slack' && channel.webhookCredentialId === candidate.credentialId);
    const shouldSend = status === 'firing'
      ? !delivery.firingSentAt
      : delivery.firingSentAt && !delivery.resolvedSentAt;
    if (!rule.enabled || !configured || !shouldSend) {
      await tx.update(alertSlackDeliveries).set({ availableAt: null, leaseId: null }).where(key);
      return null;
    }

    const scope = and(eq(alertEvents.ruleId, rule.id), eq(alertSlackDeliveries.credentialId, candidate.credentialId));
    const [inFlight] = await tx.select({ eventId: alertSlackDeliveries.eventId }).from(alertSlackDeliveries)
      .innerJoin(alertEvents, eq(alertEvents.id, alertSlackDeliveries.eventId))
      .where(and(scope, isNotNull(alertSlackDeliveries.leaseId), gt(alertSlackDeliveries.availableAt, now)))
      .limit(1);
    if (inFlight) {
      await tx.update(alertSlackDeliveries)
        .set({ availableAt: new Date(now.getTime() + pollMs), leaseId: null }).where(key);
      return null;
    }
    if (status === 'firing' && rule.cooldownMinutes > 0) {
      const [previous] = await tx.select({ sentAt: alertSlackDeliveries.firingSentAt }).from(alertSlackDeliveries)
        .innerJoin(alertEvents, eq(alertEvents.id, alertSlackDeliveries.eventId))
        .where(and(scope, isNotNull(alertSlackDeliveries.firingSentAt)))
        .orderBy(desc(alertSlackDeliveries.firingSentAt))
        .limit(1);
      if (previous?.sentAt) {
        const eligibleAt = new Date(previous.sentAt.getTime() + rule.cooldownMinutes * 60_000);
        if (eligibleAt > now) {
          await tx.update(alertSlackDeliveries).set({ availableAt: eligibleAt, leaseId: null }).where(key);
          return null;
        }
      }
    }

    const leaseId = randomUUID();
    const attempt = delivery.attempts + 1;
    await tx.update(alertSlackDeliveries).set({
      leaseId, attempts: attempt, availableAt: new Date(now.getTime() + leaseMs),
    }).where(key);
    return {
      ...candidate, leaseId, attempt,
      alert: {
        workspaceId: rule.workspaceId,
        credentialId: candidate.credentialId,
        status,
        observedAt: event.resolvedAt ?? event.firedAt,
        details: delivery.details,
      },
    };
  });
}

async function finishDelivery(
  database: DeliveryDatabase, claim: ClaimedDelivery, now: Date, failure: SlackDeliveryError | undefined,
) {
  await database.transaction(async (tx) => {
    const [rule] = await tx.select({ id: alertRules.id }).from(alertRules)
      .where(eq(alertRules.id, claim.ruleId)).for('update');
    if (!rule) return;
    const key = and(deliveryKey(claim), eq(alertSlackDeliveries.leaseId, claim.leaseId));
    const [row] = await tx.select({ resolvedAt: alertEvents.resolvedAt }).from(alertSlackDeliveries)
      .innerJoin(alertEvents, eq(alertEvents.id, alertSlackDeliveries.eventId)).where(key);
    if (!row) return;

    const firing = claim.alert.status === 'firing';
    if (failure) {
      const retry = failure.retryable && (!firing || !row.resolvedAt);
      const backoffMs = Math.min(300_000, pollMs * 2 ** Math.min(claim.attempt - 1, 6));
      const next = retry ? new Date(now.getTime() + Math.max(backoffMs, failure.retryAfterMs)) : null;
      await tx.update(alertSlackDeliveries).set({ leaseId: null, availableAt: next }).where(key);
      return;
    }

    await tx.update(alertSlackDeliveries).set({
      ...(firing ? { firingSentAt: now } : { resolvedSentAt: now }),
      leaseId: null,
      attempts: 0,
      // If recovery raced with the firing POST, make its message eligible now.
      availableAt: firing && row.resolvedAt ? now : null,
    }).where(key);
    const notification = {
      type: 'slack', webhookCredentialId: claim.credentialId, status: claim.alert.status, sentAt: now.toISOString(),
    };
    await tx.update(alertEvents).set({
      notified: sql`${alertEvents.notified} || ${JSON.stringify([notification])}::jsonb`,
    }).where(eq(alertEvents.id, claim.eventId));
  });
}

export async function deliverSlackAlertsOnce(
  send: SendSlackAlert, signal: AbortSignal, database: DeliveryDatabase = db, clock = () => new Date(),
) {
  for (let work = 0; work < batchSize && !signal.aborted; work++) {
    const claim = await claimDelivery(database, clock());
    if (claim === undefined) return;
    if (!claim) continue;
    let failure: SlackDeliveryError | undefined;
    try {
      await send(claim.alert, signal);
    } catch (error) {
      failure = error instanceof SlackDeliveryError ? error : new SlackDeliveryError('Slack delivery failed.', true);
      if (!signal.aborted) console.warn('Slack alert delivery failed', claim.eventId, failure.message);
    }
    await finishDelivery(database, claim, clock(), failure);
  }
}

export async function runSlackAlerts(send: SendSlackAlert, signal: AbortSignal) {
  while (!signal.aborted) {
    try {
      await deliverSlackAlertsOnce(send, signal);
    } catch {
      if (!signal.aborted) console.warn('Could not process pending Slack alerts.');
    }
    try {
      await delay(pollMs, undefined, { signal });
    } catch (error) {
      if (!signal.aborted) throw error;
    }
  }
}
