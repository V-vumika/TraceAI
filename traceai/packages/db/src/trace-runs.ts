import { eq, inArray, isNotNull } from 'drizzle-orm';
import { db } from './client';
import { workflowRuns, workflows, workflowVersions } from './schema';

export function readTraceRuns(runIds: string[]) {
  return db.select({
    runId: workflowRuns.id,
    workspaceId: workflows.workspaceId,
    workflowId: workflowRuns.workflowId,
    versionId: workflowRuns.workflowVersionId,
    version: workflowVersions.version,
    isReplay: isNotNull(workflowRuns.replay),
    isEval: isNotNull(workflowRuns.evalRunId),
  }).from(workflowRuns)
    .innerJoin(workflows, eq(workflowRuns.workflowId, workflows.id))
    .leftJoin(workflowVersions, eq(workflowRuns.workflowVersionId, workflowVersions.id))
    .where(inArray(workflowRuns.id, runIds));
}
