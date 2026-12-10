import { createHash } from 'node:crypto';
import { eq } from 'drizzle-orm';
import { db } from './client';
import { apiKeys } from './schema';

export const workspaceKeyPrefix = 'traceai_';
const keyPattern = /^traceai_[A-Za-z0-9_-]{43}$/;

export function hashWorkspaceKey(key: string) {
  return createHash('sha256').update(key).digest('hex');
}

export async function apiKeyWorkspace(key: string) {
  if (!keyPattern.test(key)) return;
  const record = await db.query.apiKeys.findFirst({
    columns: { workspaceId: true },
    where: eq(apiKeys.keyHash, hashWorkspaceKey(key)),
  });
  return record?.workspaceId;
}
