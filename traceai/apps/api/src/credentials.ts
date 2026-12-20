import { randomUUID } from 'node:crypto';
import {
  createLocalCredentialKeyring,
  encryptCredential,
  parseMasterKey,
  type CredentialBinding,
  type CredentialKeyring,
} from '@traceai/crypto';
import { credentials, db, memberships, type RunTransaction } from '@traceai/db';
import { GraphCompilationError } from '@traceai/engine';
import { llmConfig, type Graph } from '@traceai/nodes';
import { and, asc, eq, inArray } from 'drizzle-orm';
import type { FastifyPluginAsync } from 'fastify';
import { z } from 'zod';
import { writeAuditLog } from './audit-log';

const workspaceRoles = ['owner', 'member'];
const idSchema = z.uuid().transform((value) => value.toLowerCase());
const name = z.string().trim().min(1).max(100);
const value = z.string().min(1).max(16_384);
const createSchema = z.strictObject({
  name,
  type: z.string().regex(/^[a-z][a-z0-9_]{0,63}$/),
  value,
});
const updateSchema = z
  .strictObject({ name: name.optional(), value: value.optional() })
  .refine((input) => input.name !== undefined || input.value !== undefined);

// All reads and mutation responses use this projection.
const metadata = {
  id: credentials.id,
  workspaceId: credentials.workspaceId,
  name: credentials.name,
  type: credentials.type,
  createdBy: credentials.createdBy,
  createdAt: credentials.createdAt,
  updatedAt: credentials.updatedAt,
};

export async function validatePublishCredentials(tx: RunTransaction, workspaceId: string, graph: Graph) {
  const references = graph.nodes.flatMap(({ id, data }) => {
    if (data.nodeType !== 'llm') return [];
    const { provider, credentialId } = llmConfig.parse(data.config ?? {});
    return provider === 'openai' && credentialId
      ? [{ nodeId: id, credentialId: credentialId.toLowerCase() }]
      : [];
  });
  if (references.length === 0) return;

  const rows = await tx.select({ id: credentials.id }).from(credentials).where(and(
    eq(credentials.workspaceId, workspaceId),
    eq(credentials.type, 'openai'),
    inArray(credentials.id, references.map(({ credentialId }) => credentialId)),
  ));
  const available = new Set(rows.map(({ id }) => id));
  const missing = references.filter(({ credentialId }) => !available.has(credentialId));
  if (missing.length > 0) {
    throw new GraphCompilationError(missing.map(({ nodeId }) => ({
      code: 'invalid-credential',
      message: 'Select an available OpenAI credential from this workspace.',
      nodeIds: [nodeId],
      edgeIds: [],
    })));
  }
}

type Options = {
  masterKey: string | undefined;
  requireWorkspaceRole: (
    userId: string,
    workspaceId: string,
    allowedRoles: string[],
  ) => Promise<{ role: string } | null>;
  problem: (status: number, detail: string, instance: string) => Record<string, unknown>;
};

class CredentialError extends Error {
  constructor(
    readonly statusCode: number,
    message: string,
  ) {
    super(message);
  }
}

function readId(raw: string) {
  const parsed = idSchema.safeParse(raw);
  if (!parsed.success) throw new CredentialError(400, 'Invalid ID.');
  return parsed.data;
}

function checkOwner(role: string) {
  if (role !== 'owner')
    throw new CredentialError(403, 'Only workspace owners can manage credentials.');
}

async function findCredential(userId: string, id: string) {
  const [row] = await db
    .select({ credential: metadata, role: memberships.role })
    .from(credentials)
    .innerJoin(memberships, eq(credentials.workspaceId, memberships.workspaceId))
    .where(
      and(
        eq(credentials.id, id),
        eq(memberships.userId, userId),
        inArray(memberships.role, workspaceRoles),
      ),
    )
    .limit(1);
  if (!row) throw new CredentialError(404, 'Credential not found.');
  return row;
}

async function sealValue(
  secret: string,
  binding: CredentialBinding,
  keyring: CredentialKeyring | undefined,
) {
  if (!keyring) throw new CredentialError(503, 'Credential encryption is unavailable.');
  const plaintext = Buffer.from(secret, 'utf8');
  try {
    return await encryptCredential(plaintext, binding, keyring);
  } finally {
    plaintext.fill(0);
  }
}

export const credentialRoutes: FastifyPluginAsync<Options> = async (app, options) => {
  let keyring: CredentialKeyring | undefined;
  if (options.masterKey) {
    try {
      const key = parseMasterKey(options.masterKey);
      try {
        keyring = createLocalCredentialKeyring(1, new Map([[1, key]]));
      } finally {
        key.fill(0);
      }
    } catch {
      app.log.error('Credential encryption is unavailable. Check MASTER_KEY.');
    }
  }

  app.addHook('onRequest', async (request) => {
    await request.jwtVerify();
  });

  app.setErrorHandler((error, request, reply) => {
    // Parser and driver errors may include request fragments or SQL parameters.
    const statusCode =
      typeof error === 'object' &&
      error !== null &&
      'statusCode' in error &&
      typeof error.statusCode === 'number' &&
      error.statusCode >= 400 &&
      error.statusCode < 600
        ? error.statusCode
        : 500;
    if (statusCode >= 500) request.log.error({ statusCode }, 'Credential request failed');
    const detail =
      error instanceof CredentialError
        ? error.message
        : statusCode === 401
          ? 'Authentication required.'
          : 'Unable to process credential request.';
    return reply
      .status(statusCode)
      .type('application/problem+json')
      .send(options.problem(statusCode, detail, request.routeOptions.url ?? '/api/v1/credentials'));
  });

  const workspacePath = '/api/v1/workspaces/:workspaceId/credentials';
  const credentialPath = '/api/v1/credentials/:credentialId';
  type WorkspaceParams = { Params: { workspaceId: string } };
  type CredentialParams = { Params: { credentialId: string } };

  app.get<WorkspaceParams>(workspacePath, async (request) => {
    const workspaceId = readId(request.params.workspaceId);
    const membership = await options.requireWorkspaceRole(
      request.user.sub,
      workspaceId,
      workspaceRoles,
    );
    if (!membership) throw new CredentialError(404, 'Workspace not found.');
    const rows = await db
      .select(metadata)
      .from(credentials)
      .where(eq(credentials.workspaceId, workspaceId))
      .orderBy(asc(credentials.name), asc(credentials.id));
    return { credentials: rows };
  });

  app.post<WorkspaceParams>(workspacePath, async (request, reply) => {
    const workspaceId = readId(request.params.workspaceId);
    const membership = await options.requireWorkspaceRole(
      request.user.sub,
      workspaceId,
      workspaceRoles,
    );
    if (!membership) throw new CredentialError(404, 'Workspace not found.');
    checkOwner(membership.role);
    const parsed = createSchema.safeParse(request.body);
    if (!parsed.success)
      throw new CredentialError(400, 'A valid name, type, and value are required.');
    const id = randomUUID();
    const { name, type, value } = parsed.data;
    const envelope = await sealValue(value, { workspaceId, credentialId: id }, keyring);
    const credential = await db.transaction(async (tx) => {
      const actorId = request.user.sub;
      const [created] = await tx.insert(credentials)
        .values({ id, workspaceId, name, type, ...envelope, createdBy: actorId }).returning(metadata);
      if (!created) throw new Error('Credential insert returned no row.');
      await writeAuditLog(tx, { workspaceId, actorId, action: 'credential.created', targetType: 'credential', targetId: id });
      return created;
    });
    return reply.status(201).send({ credential });
  });

  app.get<CredentialParams>(credentialPath, async (request) => {
    const { credential } = await findCredential(
      request.user.sub,
      readId(request.params.credentialId),
    );
    return { credential };
  });

  app.patch<CredentialParams>(credentialPath, async (request) => {
    const { credential: existing, role } = await findCredential(
      request.user.sub,
      readId(request.params.credentialId),
    );
    checkOwner(role);
    const parsed = updateSchema.safeParse(request.body);
    if (!parsed.success)
      throw new CredentialError(400, 'Supply a valid name or replacement value.');
    const { id, workspaceId } = existing;
    const { name, value } = parsed.data;
    const envelope =
      value === undefined
        ? undefined
        : await sealValue(value, { workspaceId, credentialId: id }, keyring);
    const credential = await db.transaction(async (tx) => {
      const [updated] = await tx.update(credentials).set({ name, ...envelope, updatedAt: new Date() })
        .where(and(eq(credentials.id, id), eq(credentials.workspaceId, workspaceId))).returning(metadata);
      if (!updated) throw new CredentialError(404, 'Credential not found.');
      await writeAuditLog(tx, {
        workspaceId, actorId: request.user.sub, action: 'credential.updated', targetType: 'credential', targetId: id,
        metadata: { nameSupplied: name !== undefined, valueReplaced: value !== undefined },
      });
      return updated;
    });
    return { credential };
  });

  app.delete<CredentialParams>(credentialPath, async (request, reply) => {
    const { credential, role } = await findCredential(
      request.user.sub,
      readId(request.params.credentialId),
    );
    checkOwner(role);
    const { id, workspaceId } = credential;
    await db.transaction(async (tx) => {
      const [deleted] = await tx.delete(credentials).where(and(eq(credentials.id, id), eq(credentials.workspaceId, workspaceId)))
        .returning({ id: credentials.id });
      if (!deleted) throw new CredentialError(404, 'Credential not found.');
      await writeAuditLog(tx, {
        workspaceId, actorId: request.user.sub, action: 'credential.deleted', targetType: 'credential', targetId: id,
      });
    });
    return reply.status(204).send();
  });
};
