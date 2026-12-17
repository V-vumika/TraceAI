import { alertEvents, alertMetrics, alertOperators, alertRules, credentials, db, memberships } from '@traceai/db';
import { and, desc, eq, inArray } from 'drizzle-orm';
import type { FastifyPluginAsync, FastifyReply, FastifyRequest } from 'fastify';
import { z } from 'zod';

const workspaceRoles = ['owner', 'member'];
const uuid = z.uuid().transform((value) => value.toLowerCase());
const MAX_INT = 2_147_483_647;
const channelsSchema = z.array(z.discriminatedUnion('type', [
  z.strictObject({ type: z.literal('slack'), webhookCredentialId: uuid }),
  z.strictObject({ type: z.literal('email'), to: z.array(z.email().max(254)).min(1).max(20) }),
  z.strictObject({ type: z.literal('webhook'), webhookCredentialId: uuid }),
])).max(20);

const ruleSchema = z.strictObject({
  name: z.string().trim().min(1).max(100),
  workflowId: uuid.nullable().optional(),
  metric: z.enum(alertMetrics),
  operator: z.enum(alertOperators),
  threshold: z.number().nonnegative().transform(String),
  windowMinutes: z.int().min(1).max(43_200),
  cooldownMinutes: z.int().min(0).max(MAX_INT).optional(),
  channels: channelsSchema.optional(),
  enabled: z.boolean().optional(),
});
const updateSchema = ruleSchema.partial().refine((value) => Object.keys(value).length > 0);
const queryInteger = z.string().regex(/^\d+$/).transform(Number);
const eventQuery = z.strictObject({
  ruleId: uuid.optional(),
  limit: queryInteger.pipe(z.int().min(1).max(100)).default(50),
  offset: queryInteger.pipe(z.int().min(0).max(MAX_INT)).default(0),
});

type Options = {
  requireWorkspaceRole: (
    userId: string, workspaceId: string, allowedRoles: string[],
  ) => Promise<{ role: string } | null>;
  sendProblem: (reply: FastifyReply, status: number, detail: string, instance: string) => FastifyReply;
};

type WorkspaceParams = { Params: { workspaceId: string } };
type RuleParams = { Params: { ruleId: string } };
type AlertRule = typeof alertRules.$inferSelect;

async function channelsAvailable(workspaceId: string, channels: z.output<typeof channelsSchema> = []) {
  const webhookChannels = channels.filter((channel) => channel.type !== 'email');
  if (webhookChannels.length === 0) return true;
  const rows = await db.select({ id: credentials.id, type: credentials.type }).from(credentials).where(and(
    eq(credentials.workspaceId, workspaceId),
    inArray(credentials.id, webhookChannels.map((channel) => channel.webhookCredentialId)),
  ));
  const types = new Map(rows.map(({ id, type }) => [id, type]));
  return webhookChannels.every((channel) => types.get(channel.webhookCredentialId) === channel.type);
}

function scopedRule(id: string, workspaceId: string) {
  return and(eq(alertRules.id, id), eq(alertRules.workspaceId, workspaceId));
}

export const alertRoutes: FastifyPluginAsync<Options> = async (app, { requireWorkspaceRole, sendProblem }) => {
  app.addHook('onRequest', async (request, reply) => {
    reply.header('Cache-Control', 'no-store');
    try {
      await request.jwtVerify();
    } catch {
      return sendProblem(reply, 401, 'Unauthorized.', request.url);
    }
  });

  function checkOwner(role: string, request: FastifyRequest, reply: FastifyReply) {
    if (role === 'owner') return true;
    sendProblem(reply, 403, 'Only workspace owners can manage alert rules.', request.url);
    return false;
  }

  async function workspaceAccess(request: FastifyRequest<WorkspaceParams>, reply: FastifyReply, write = false) {
    const workspaceId = uuid.safeParse(request.params.workspaceId);
    if (!workspaceId.success) {
      sendProblem(reply, 400, 'Invalid workspace ID.', request.url);
      return;
    }
    const membership = await requireWorkspaceRole(request.user.sub, workspaceId.data, workspaceRoles);
    if (!membership) {
      sendProblem(reply, 404, 'Workspace not found.', request.url);
      return;
    }
    if (write && !checkOwner(membership.role, request, reply)) return;
    return workspaceId.data;
  }

  async function ruleAccess(request: FastifyRequest<RuleParams>, reply: FastifyReply, write = false) {
    const ruleId = uuid.safeParse(request.params.ruleId);
    if (!ruleId.success) {
      sendProblem(reply, 400, 'Invalid alert rule ID.', request.url);
      return;
    }
    const [row] = await db.select({ alertRule: alertRules, role: memberships.role })
      .from(alertRules)
      .innerJoin(memberships, eq(memberships.workspaceId, alertRules.workspaceId))
      .where(and(
        eq(alertRules.id, ruleId.data),
        eq(memberships.userId, request.user.sub),
        inArray(memberships.role, workspaceRoles),
      ))
      .limit(1);
    if (!row) {
      sendProblem(reply, 404, 'Alert rule not found.', request.url);
      return;
    }
    if (write && !checkOwner(row.role, request, reply)) return;
    return row.alertRule;
  }

  async function saveRule(
    query: PromiseLike<AlertRule[]>, request: FastifyRequest, reply: FastifyReply, status: 200 | 201,
  ) {
    try {
      const [alertRule] = await query;
      if (alertRule) return reply.code(status).send({ alertRule });
      if (status === 200) return sendProblem(reply, 404, 'Alert rule not found.', request.url);
      throw new Error('Alert rule insert returned no row.');
    } catch (error) {
      const cause = error instanceof Error ? error.cause : undefined;
      if (cause && typeof cause === 'object' && 'constraint_name' in cause) {
        if (cause.constraint_name === 'alert_rules_workspace_workflow_fk') {
          return sendProblem(reply, 404, 'Workflow not found in this workspace.', request.url);
        }
        if (cause.constraint_name === 'alert_rules_threshold_check') {
          return sendProblem(reply, 400, 'Error rate thresholds must be between 0 and 1.', request.url);
        }
      }
      throw error;
    }
  }

  const rulesPath = '/api/v1/workspaces/:workspaceId/alert-rules';
  const rulePath = '/api/v1/alert-rules/:ruleId';

  app.get<WorkspaceParams>(rulesPath, async (request, reply) => {
    const workspaceId = await workspaceAccess(request, reply);
    if (!workspaceId) return reply;
    const rules = await db.select().from(alertRules).where(eq(alertRules.workspaceId, workspaceId))
      .orderBy(desc(alertRules.createdAt), desc(alertRules.id));
    return { alertRules: rules };
  });

  app.post<WorkspaceParams>(rulesPath, async (request, reply) => {
    const workspaceId = await workspaceAccess(request, reply, true);
    if (!workspaceId) return reply;
    const body = ruleSchema.safeParse(request.body);
    if (!body.success) return sendProblem(reply, 400, 'Invalid alert rule settings.', request.url);
    if (!await channelsAvailable(workspaceId, body.data.channels)) {
      return sendProblem(reply, 400, 'Select webhook credentials of the matching type in this workspace.', request.url);
    }
    return saveRule(db.insert(alertRules).values({ ...body.data, workspaceId }).returning(), request, reply, 201);
  });

  app.get<RuleParams>(rulePath, async (request, reply) => {
    const alertRule = await ruleAccess(request, reply);
    if (!alertRule) return reply;
    return { alertRule };
  });

  app.patch<RuleParams>(rulePath, async (request, reply) => {
    const alertRule = await ruleAccess(request, reply, true);
    if (!alertRule) return reply;
    const body = updateSchema.safeParse(request.body);
    if (!body.success) return sendProblem(reply, 400, 'Send at least one valid alert rule setting.', request.url);
    if (!await channelsAvailable(alertRule.workspaceId, body.data.channels)) {
      return sendProblem(reply, 400, 'Select webhook credentials of the matching type in this workspace.', request.url);
    }
    const query = db.update(alertRules).set({ ...body.data, updatedAt: new Date() })
      .where(scopedRule(alertRule.id, alertRule.workspaceId)).returning();
    return saveRule(query, request, reply, 200);
  });

  app.delete<RuleParams>(rulePath, async (request, reply) => {
    const alertRule = await ruleAccess(request, reply, true);
    if (!alertRule) return reply;
    const [deleted] = await db.delete(alertRules).where(scopedRule(alertRule.id, alertRule.workspaceId))
      .returning({ id: alertRules.id });
    if (!deleted) return sendProblem(reply, 404, 'Alert rule not found.', request.url);
    return reply.code(204).send();
  });

  app.get<WorkspaceParams>('/api/v1/workspaces/:workspaceId/alert-events', async (request, reply) => {
    const workspaceId = await workspaceAccess(request, reply);
    if (!workspaceId) return reply;
    const params = eventQuery.safeParse(request.query);
    if (!params.success) return sendProblem(reply, 400, 'Invalid alert event filters.', request.url);
    const { ruleId, limit, offset } = params.data;
    const rows = await db.select({ event: alertEvents }).from(alertEvents)
      .innerJoin(alertRules, eq(alertRules.id, alertEvents.ruleId))
      .where(and(eq(alertRules.workspaceId, workspaceId), ruleId ? eq(alertEvents.ruleId, ruleId) : undefined))
      .orderBy(desc(alertEvents.firedAt), desc(alertEvents.id))
      .limit(limit).offset(offset);
    return { alertEvents: rows.map(({ event }) => event) };
  });
};
