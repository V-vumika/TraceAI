import { and, eq, gt, inArray, isNull, lte, sql } from 'drizzle-orm';
import type { db } from './client';
import {
  recordRunUpdate,
  recordStepUpdates,
  runEventColumns,
  stepEventColumns,
} from './run-events';
import { stepRuns, workflowRuns } from './schema';

const runTransitions = {
  queued: ['running', 'cancelled', 'timed_out'],
  running: ['waiting', 'succeeded', 'failed', 'cancelled', 'timed_out'],
  waiting: ['running', 'cancelled', 'timed_out'],
  succeeded: [],
  failed: [],
  cancelled: [],
  timed_out: [],
} as const;

const stepTransitions = {
  pending: ['queued', 'skipped', 'cancelled'],
  queued: ['running', 'cancelled'],
  running: ['succeeded', 'failed', 'retrying', 'waiting', 'cancelled'],
  retrying: ['running', 'cancelled'],
  waiting: ['running', 'succeeded', 'failed', 'cancelled'],
  succeeded: [],
  failed: [],
  skipped: [],
  cancelled: [],
} as const;

type RunStatus = keyof typeof runTransitions;
type StepStatus = keyof typeof stepTransitions;
type UpdateConnection = Pick<typeof db, 'update'>;
type StepKey = Pick<typeof stepRuns.$inferSelect, 'runId' | 'nodeId' | 'iteration' | 'attempt'> & {
  leaseId?: string | null;
};
const stepLeaseExpiry = sql`clock_timestamp() + interval '60 seconds'`;
const runDeadline = sql`(${workflowRuns.createdAt} AT TIME ZONE 'UTC') + ${workflowRuns.maxDurationMs} * interval '1 millisecond'`;
export const overdueRun = and(
  inArray(workflowRuns.status, ['queued', 'running', 'waiting']),
  sql`${runDeadline} <= clock_timestamp()`,
);
export type RunTransaction = Parameters<Parameters<typeof db.transaction>[0]>[0];

export async function lockRun(tx: RunTransaction, runId: string) {
  const [run] = await tx
    .select({
      status: workflowRuns.status,
      maxDurationMs: workflowRuns.maxDurationMs,
      isSingleStepReplay: sql<boolean>`${workflowRuns.replay} is not null and ${workflowRuns.replay}->>'fromNodeId' is null`,
      evalNodeId: workflowRuns.evalNodeId,
    })
    .from(workflowRuns)
    .where(eq(workflowRuns.id, runId))
    .for('update');
  return run;
}

export async function remainingRunDurationMs(tx: RunTransaction, runId: string) {
  const [run] = await tx
    .select({
      remaining: sql<number | null>`
        (extract(epoch FROM (${runDeadline} - clock_timestamp())) * 1000)::double precision
      `,
    })
    .from(workflowRuns)
    .where(eq(workflowRuns.id, runId));
  return run?.remaining ?? null;
}

export async function timeOutRun(tx: RunTransaction, runId: string): Promise<boolean> {
  // Mark the run first to keep the same lock order as claims and advancement.
  const [run] = await tx
    .update(workflowRuns)
    .set({ status: 'timed_out', finishedAt: sql`clock_timestamp() AT TIME ZONE 'UTC'` })
    .where(and(eq(workflowRuns.id, runId), overdueRun))
    .returning(runEventColumns);
  if (!run) return false;
  await cancelRemainingSteps(tx, runId, true);
  recordRunUpdate(tx, run);
  return true;
}

export async function cancelRemainingSteps(
  tx: RunTransaction,
  runId: string,
  includeRunning = false,
) {
  const open = ['pending', 'queued', 'retrying', 'waiting'];
  if (includeRunning) open.push('running');
  const cancelled = await tx
    .update(stepRuns)
    .set({
      status: 'cancelled',
      finishedAt: sql`now()`,
      retryAt: null,
      resumeAt: null,
      leaseId: null,
      leaseExpiresAt: null,
    })
    .where(and(eq(stepRuns.runId, runId), inArray(stepRuns.status, open)))
    .returning(stepEventColumns);
  recordStepUpdates(tx, cancelled);
}

export function ownsStepLease(leaseId: string) {
  return and(eq(stepRuns.leaseId, leaseId), gt(stepRuns.leaseExpiresAt, sql`clock_timestamp()`));
}

type RunningStepLease = { id: string; attempt: number; leaseId: string };

function runningStepLease({ id, attempt, leaseId }: RunningStepLease) {
  return and(
    eq(stepRuns.id, id),
    eq(stepRuns.attempt, attempt),
    eq(stepRuns.status, 'running'),
    ownsStepLease(leaseId),
  );
}

export async function recordStepSpan(
  connection: UpdateConnection,
  lease: RunningStepLease,
  spanId: string,
) {
  await connection.update(stepRuns).set({ spanId }).where(runningStepLease(lease));
}

export async function renewStepLease(
  connection: UpdateConnection,
  lease: RunningStepLease,
): Promise<boolean> {
  const [renewed] = await connection
    .update(stepRuns)
    .set({ leaseExpiresAt: stepLeaseExpiry })
    .where(runningStepLease(lease))
    .returning({ id: stepRuns.id });
  return Boolean(renewed);
}

function checkTransition(allowed: readonly string[] | undefined, from: string, to: string) {
  if (!allowed?.includes(to)) throw new Error(`Invalid state transition: ${from} -> ${to}`);
}

export async function transitionRun(
  connection: UpdateConnection,
  runId: string,
  from: RunStatus,
  to: RunStatus,
  { output }: { output?: unknown } = {},
) {
  checkTransition(runTransitions[from], from, to);
  const [row] = await connection
    .update(workflowRuns)
    .set({
      status: to,
      output,
      startedAt: from === 'queued' && to === 'running' ? sql`now()` : undefined,
      finishedAt: runTransitions[to].length === 0 ? sql`now()` : undefined,
    })
    .where(and(eq(workflowRuns.id, runId), eq(workflowRuns.status, from)))
    .returning();
  recordRunUpdate(connection, row);
  return row;
}

export async function transitionStep(
  connection: UpdateConnection,
  key: StepKey,
  from: StepStatus,
  to: StepStatus,
  {
    input,
    output,
    error,
    logs,
    branch,
    attempt,
    retryAt,
    resumeAt,
  }: {
    input?: unknown;
    output?: unknown;
    error?: unknown;
    logs?: string[];
    branch?: string | null;
    attempt?: number;
    retryAt?: Date;
    resumeAt?: Date;
  } = {},
) {
  checkTransition(stepTransitions[from], from, to);
  const [row] = await connection
    .update(stepRuns)
    .set({
      status: to,
      input,
      output,
      error,
      logs: from === 'retrying' && to === 'running' ? null : logs,
      branch,
      attempt,
      retryAt: from === 'retrying' ? null : retryAt,
      queuedAt: to === 'queued' ? sql`clock_timestamp()` : undefined,
      resumeAt: to === 'running' || to === 'waiting' ? resumeAt : null,
      leaseId: to === 'running' ? sql`gen_random_uuid()` : null,
      leaseExpiresAt: to === 'running' ? stepLeaseExpiry : null,
      startedAt:
        to === 'running'
          ? from === 'waiting'
            ? sql`coalesce(${stepRuns.startedAt}, now())`
            : sql`now()`
          : undefined,
      finishedAt: stepTransitions[to].length === 0 ? sql`now()` : undefined,
    })
    .where(
      and(
        eq(stepRuns.runId, key.runId),
        eq(stepRuns.nodeId, key.nodeId),
        eq(stepRuns.iteration, key.iteration),
        eq(stepRuns.status, from),
        eq(stepRuns.attempt, key.attempt),
        // Unleased running rows can still exist during the additive migration.
        from === 'running'
          ? key.leaseId
            ? ownsStepLease(key.leaseId)
            : isNull(stepRuns.leaseId)
          : undefined,
        from === 'retrying' && to === 'running' ? lte(stepRuns.retryAt, new Date()) : undefined,
        from === 'waiting' && to === 'running'
          ? lte(stepRuns.resumeAt, sql`clock_timestamp()`)
          : undefined,
      ),
    )
    .returning();
  if (row) recordStepUpdates(connection, [row]);
  return row;
}
