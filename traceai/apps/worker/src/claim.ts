import { db, transitionStep, type stepRuns } from '@traceai/db';
import type { StepJob } from '@traceai/engine';

export type ClaimedStep = typeof stepRuns.$inferSelect;

export async function claimStep(
  job: StepJob,
  connection: Pick<typeof db, 'update'> = db,
): Promise<ClaimedStep | undefined> {
  if (job.resume) return transitionStep(connection, job, 'waiting', 'running');
  return transitionStep(connection, job, job.attempt === 1 ? 'queued' : 'retrying', 'running');
}
