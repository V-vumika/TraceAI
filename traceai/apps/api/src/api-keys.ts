import { createHash, randomBytes } from 'node:crypto';
import { apiKeys, db, memberships } from '@traceai/db';
import { and, desc, eq, inArray } from 'drizzle-orm';
import type { FastifyPluginAsync, FastifyReply, FastifyRequest } from 'fastify';
import { z } from 'zod';

const keyPrefix = 'traceai_';
const keyPattern = /^traceai_[A-Za-z0-9_-]{43}$/;
const uuid = z.uuid();
const createSchema = z.strictObject({ name: z.string().trim().min(1).max(100) });

const metadata = {
  id: apiKeys.id,
  workspaceId: apiKeys.workspaceId,
  name: apiKeys.name,
  createdBy: apiKeys.createdBy,
  createdAt: apiKeys.createdAt,
};

function hashKey(key: string) {
  return createHash('sha256').update(key).digest('hex');
}

export function readWorkspaceBearer(authorization: string | undefined) {
  const token = /^Bearer\s+(\S+)$/i.exec(authorization ?? '')?.[1];
  return token?.startsWith(keyPrefix) ? token : undefined;
}

export async function apiKeyWorkspace(key: string) {
  if (!keyPattern.test(key)) return;
  const record = await db.query.apiKeys.findFirst({
    columns: { workspaceId: true },
    where: eq(apiKeys.keyHash, hashKey(key)),
  });
  return record?.workspaceId;
}

type Options = {
  requireWorkspaceRole: (
    userId: string,
    workspaceId: string,
    allowedRoles: string[],
  ) => Promise<{ role: string } | null>;
  sendProblem: (
    reply: FastifyReply,
    status: number,
    detail: string,
    instance: string,
  ) => FastifyReply;
};

type WorkspaceParams = { Params: { workspaceId: string } };

export const apiKeyRoutes: FastifyPluginAsync<Options> = async (app, options) => {
  app.addHook('onRequest', async (request) => {
    await request.jwtVerify();
  });

  async function ownerWorkspace(request: FastifyRequest<WorkspaceParams>, reply: FastifyReply) {
    const workspaceId = request.params.workspaceId;
    if (!uuid.safeParse(workspaceId).success) {
      options.sendProblem(reply, 400, 'Invalid workspace ID.', request.url);
      return;
    }
    const membership = await options.requireWorkspaceRole(request.user.sub, workspaceId, [
      'owner',
      'member',
    ]);
    if (!membership) {
      options.sendProblem(reply, 404, 'Workspace not found.', request.url);
      return;
    }
    if (membership.role !== 'owner') {
      options.sendProblem(reply, 403, 'Only workspace owners can manage API keys.', request.url);
      return;
    }
    return workspaceId;
  }

  const workspacePath = '/api/v1/workspaces/:workspaceId/api-keys';

  app.post<WorkspaceParams>(workspacePath, async (request, reply) => {
    const workspaceId = await ownerWorkspace(request, reply);
    if (!workspaceId) return reply;
    const body = createSchema.safeParse(request.body);
    if (!body.success) {
      return options.sendProblem(
        reply,
        400,
        'A key name of 1 to 100 characters is required.',
        request.url,
      );
    }

    const key = keyPrefix + randomBytes(32).toString('base64url');
    const [apiKey] = await db
      .insert(apiKeys)
      .values({
        workspaceId,
        name: body.data.name,
        keyHash: hashKey(key),
        createdBy: request.user.sub,
      })
      .returning(metadata);
    if (!apiKey) throw new Error('Failed to create API key.');
    return reply.header('Cache-Control', 'no-store').status(201).send({ apiKey, key });
  });

  app.get<WorkspaceParams>(workspacePath, async (request, reply) => {
    const workspaceId = await ownerWorkspace(request, reply);
    if (!workspaceId) return reply;
    const keys = await db
      .select(metadata)
      .from(apiKeys)
      .where(eq(apiKeys.workspaceId, workspaceId))
      .orderBy(desc(apiKeys.createdAt), apiKeys.id);
    return { apiKeys: keys };
  });

  app.delete<{ Params: { keyId: string } }>('/api/v1/api-keys/:keyId', async (request, reply) => {
    const { keyId } = request.params;
    if (!uuid.safeParse(keyId).success) {
      return options.sendProblem(reply, 400, 'Invalid API key ID.', request.url);
    }
    const ownedWorkspaces = db
      .select({ workspaceId: memberships.workspaceId })
      .from(memberships)
      .where(and(eq(memberships.userId, request.user.sub), eq(memberships.role, 'owner')));
    const [revoked] = await db
      .delete(apiKeys)
      .where(and(eq(apiKeys.id, keyId), inArray(apiKeys.workspaceId, ownedWorkspaces)))
      .returning({ id: apiKeys.id });
    if (!revoked) return options.sendProblem(reply, 404, 'API key not found.', request.url);
    return reply.status(204).send();
  });
};
