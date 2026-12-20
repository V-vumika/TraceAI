import { db, memberships, publishGates, workflows } from '@traceai/db';
import { EvalScorerConfigError, prepareEvalScorers } from '@traceai/engine';
import { and, eq, inArray, sql } from 'drizzle-orm';
import type { FastifyPluginAsync, FastifyReply, FastifyRequest } from 'fastify';
import { z } from 'zod';
import { evalScorersSchema } from './eval-scorer-schema';
import { writeAuditLog } from './audit-log';

const uuid = z.uuid().transform((value) => value.toLowerCase());
const workspaceRoles = ['owner', 'member'];
const rate = z.number().min(0).max(1);
const gateBody = z.strictObject({
  datasetId: uuid,
  scorers: evalScorersSchema.min(1),
  rule: z.discriminatedUnion('type', [
    z.strictObject({ type: z.literal('absolute'), min_pass_rate: rate }),
    z.strictObject({ type: z.literal('relative'), max_drop: rate }),
  ]),
  enabled: z.boolean().default(true),
});

type Options = {
  sendProblem: (reply: FastifyReply, status: number, detail: string, instance: string) => FastifyReply;
};
type Params = { Params: { workflowId: string } };

export const publishGateRoutes: FastifyPluginAsync<Options> = async (app, { sendProblem }) => {
  const path = '/api/v1/workflows/:workflowId/publish-gate';

  app.addHook('onRequest', async (request, reply) => {
    reply.header('Cache-Control', 'no-store');
    try {
      await request.jwtVerify();
    } catch {
      return sendProblem(reply, 401, 'Unauthorized.', request.url);
    }
  });

  async function access(request: FastifyRequest<Params>, reply: FastifyReply, write = false) {
    const workflowId = uuid.safeParse(request.params.workflowId);
    if (!workflowId.success) {
      sendProblem(reply, 400, 'Invalid workflow ID.', request.url);
      return;
    }
    const [workflow] = await db.select({ workflowId: workflows.id, workspaceId: workflows.workspaceId, role: memberships.role })
      .from(workflows).innerJoin(memberships, eq(memberships.workspaceId, workflows.workspaceId))
      .where(and(eq(workflows.id, workflowId.data), eq(memberships.userId, request.user.sub), inArray(memberships.role, workspaceRoles)))
      .limit(1);
    if (!workflow) {
      sendProblem(reply, 404, 'Workflow not found.', request.url);
      return;
    }
    if (write && workflow.role !== 'owner') {
      sendProblem(reply, 403, 'Only workspace owners can manage publish gates.', request.url);
      return;
    }
    return { workflowId: workflow.workflowId, workspaceId: workflow.workspaceId };
  }

  app.get<Params>(path, async (request, reply) => {
    const workflow = await access(request, reply);
    if (!workflow) return reply;
    const [publishGate] = await db.select().from(publishGates).where(eq(publishGates.workflowId, workflow.workflowId));
    return { publishGate: publishGate ?? null };
  });

  app.put<Params>(path, async (request, reply) => {
    const workflow = await access(request, reply, true);
    if (!workflow) return reply;
    const body = gateBody.safeParse(request.body);
    if (!body.success) {
      return sendProblem(reply, 400, 'Choose a dataset, 1 to 20 scorers, and an absolute or relative rule with a value from 0 to 1.', request.url);
    }
    try {
      prepareEvalScorers(body.data.scorers);
    } catch (error) {
      if (error instanceof EvalScorerConfigError) return sendProblem(reply, 400, error.message, request.url);
      throw error;
    }

    try {
      const publishGate = await db.transaction(async (tx) => {
        const [saved] = await tx.insert(publishGates).values({ ...workflow, ...body.data }).onConflictDoUpdate({
          target: publishGates.workflowId,
          set: body.data,
          setWhere: and(eq(publishGates.workspaceId, workflow.workspaceId), sql`
            (${publishGates.datasetId}, ${publishGates.scorers}, ${publishGates.rule}, ${publishGates.enabled})
            IS DISTINCT FROM (excluded.dataset_id, excluded.scorers, excluded.rule, excluded.enabled)
          `),
        }).returning();
        if (!saved) return tx.query.publishGates.findFirst({ where: and(
          eq(publishGates.workflowId, workflow.workflowId), eq(publishGates.workspaceId, workflow.workspaceId),
        ) });
        await writeAuditLog(tx, {
          workspaceId: workflow.workspaceId, actorId: request.user.sub,
          action: 'publish_gate.saved', targetType: 'workflow', targetId: workflow.workflowId,
          metadata: { datasetId: saved.datasetId, enabled: saved.enabled, rule: saved.rule },
        });
        return saved;
      });
      if (!publishGate) return sendProblem(reply, 404, 'Workflow not found.', request.url);
      return { publishGate };
    } catch (error) {
      const cause = error instanceof Error ? error.cause : undefined;
      if (cause && typeof cause === 'object' && 'constraint_name' in cause) {
        if (cause.constraint_name === 'publish_gates_workspace_dataset_fk') {
          return sendProblem(reply, 404, 'Dataset not found in this workspace.', request.url);
        }
        if (cause.constraint_name === 'publish_gates_workspace_workflow_fk') {
          return sendProblem(reply, 404, 'Workflow not found.', request.url);
        }
      }
      throw error;
    }
  });

  app.delete<Params>(path, async (request, reply) => {
    const workflow = await access(request, reply, true);
    if (!workflow) return reply;
    await db.transaction(async (tx) => {
      const [removed] = await tx.delete(publishGates).where(and(
        eq(publishGates.workflowId, workflow.workflowId), eq(publishGates.workspaceId, workflow.workspaceId),
      )).returning({ workflowId: publishGates.workflowId });
      if (removed) await writeAuditLog(tx, {
        workspaceId: workflow.workspaceId, actorId: request.user.sub,
        action: 'publish_gate.removed', targetType: 'workflow', targetId: removed.workflowId,
      });
    });
    return reply.code(204).send();
  });
};
