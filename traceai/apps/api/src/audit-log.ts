import { auditLogs, db, type publishGates, type RunTransaction } from '@traceai/db';
import { and, desc, eq, lt } from 'drizzle-orm';
import type { FastifyPluginAsync, FastifyReply } from 'fastify';
import { z } from 'zod';

export type PublishGateBlockReason = 'settings_or_version_changed' | 'dataset_changed' | 'incomplete_grades' |
  'below_minimum' | 'incomplete_baseline' | 'drop_exceeded';

type AuditEvent = { workspaceId: string; actorId: string; targetId: string } & (
  | { action: 'membership.created'; targetType: 'membership'; metadata: { userId: string; role: 'owner' } }
  | { action: 'credential.created' | 'credential.deleted'; targetType: 'credential' }
  | { action: 'credential.updated'; targetType: 'credential'; metadata: { nameSupplied: boolean; valueReplaced: boolean } }
  | { action: 'api_key.created' | 'api_key.revoked'; targetType: 'api_key' }
  | { action: 'workflow.published'; targetType: 'workflow_version'; metadata: { workflowId: string; version: number; evalRunId?: string } }
  | { action: 'publish_gate.saved'; targetType: 'workflow'; metadata: {
    datasetId: string; enabled: boolean; rule: typeof publishGates.$inferSelect['rule'];
  } }
  | { action: 'publish_gate.removed'; targetType: 'workflow' }
  | { action: 'publish_gate.evaluation_started'; targetType: 'evaluation'; metadata: { workflowId: string; datasetId: string; baselineEvalRunId: string | null } }
  | { action: 'publish_gate.evaluation_blocked'; targetType: 'evaluation'; metadata: { workflowId: string; reason: PublishGateBlockReason } }
);

export async function writeAuditLog(tx: RunTransaction, event: AuditEvent) {
  const insert = tx.insert(auditLogs).values(event);
  // Clients poll by evaluation ID. Record the first rejection for that attempt.
  await (event.action === 'publish_gate.evaluation_blocked' ? insert.onConflictDoNothing() : insert);
}

const workspaceParams = z.object({ workspaceId: z.uuid() });
const pageQuery = z.strictObject({
  before: z.string().regex(/^[1-9]\d{0,18}$/).transform(BigInt).pipe(z.bigint().max(9_223_372_036_854_775_807n)).optional(),
  limit: z.string().regex(/^\d{1,3}$/).transform(Number).pipe(z.int().min(1).max(100)).default(50),
});

type Options = {
  requireWorkspaceRole: (userId: string, workspaceId: string, roles: string[]) => Promise<{ role: string } | null>;
  sendProblem: (reply: FastifyReply, status: number, detail: string, instance: string) => FastifyReply;
};

export const auditLogRoutes: FastifyPluginAsync<Options> = async (app, { requireWorkspaceRole, sendProblem }) => {
  app.get('/api/v1/workspaces/:workspaceId/audit-logs', async (request, reply) => {
    reply.header('Cache-Control', 'no-store');
    try {
      await request.jwtVerify();
    } catch {
      return sendProblem(reply, 401, 'Unauthorized.', request.url);
    }
    const params = workspaceParams.safeParse(request.params);
    const page = pageQuery.safeParse(request.query);
    if (!params.success || !page.success) return sendProblem(reply, 400, 'Invalid workspace ID or pagination.', request.url);

    const { workspaceId } = params.data;
    const membership = await requireWorkspaceRole(request.user.sub, workspaceId, ['owner', 'member']);
    if (!membership) return sendProblem(reply, 404, 'Workspace not found.', request.url);
    if (membership.role !== 'owner') return sendProblem(reply, 403, 'Only workspace owners can read the audit log.', request.url);

    const { limit, before } = page.data;
    const rows = await db.select().from(auditLogs).where(and(
      eq(auditLogs.workspaceId, workspaceId), before === undefined ? undefined : lt(auditLogs.id, before),
    )).orderBy(desc(auditLogs.id)).limit(limit + 1);
    const entries = rows.slice(0, limit).map((row) => ({ ...row, id: row.id.toString() }));
    return { entries, nextCursor: rows.length > limit ? entries.at(-1)?.id ?? null : null };
  });
};
