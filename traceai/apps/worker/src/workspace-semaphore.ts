import { workflowRuns, workflows, type RunTransaction } from '@traceai/db';
import { eq } from 'drizzle-orm';
import type { Redis } from 'ioredis';

export const defaultWorkspaceStepConcurrency = 20;
const leaseMs = 60_000;

export type WorkspaceSlot = { key: string; token: string };

const redisTimeMs = `
  local time = redis.call('TIME')
  local now = tonumber(time[1]) * 1000 + math.floor(tonumber(time[2]) / 1000)
`;

const acquire =
  redisTimeMs +
  `
  local key = KEYS[1]
  redis.call('ZREMRANGEBYSCORE', key, '-inf', now)
  if redis.call('ZCARD', key) >= tonumber(ARGV[2]) then return 0 end
  redis.call('ZADD', key, now + tonumber(ARGV[3]), ARGV[1])
  redis.call('PEXPIRE', key, ARGV[3])
  return 1
`;

const renew =
  redisTimeMs +
  `
  local key = KEYS[1]
  local expiry = redis.call('ZSCORE', key, ARGV[1])
  if not expiry or tonumber(expiry) <= now then return 0 end
  redis.call('ZADD', key, now + tonumber(ARGV[2]), ARGV[1])
  redis.call('PEXPIRE', key, ARGV[2])
  return 1
`;

export async function tryAcquireWorkspaceSlot(
  tx: RunTransaction,
  redis: Redis,
  runId: string,
  token: string,
  limit: number,
): Promise<WorkspaceSlot | undefined> {
  const [run] = await tx
    .select({ workspaceId: workflows.workspaceId })
    .from(workflowRuns)
    .innerJoin(workflows, eq(workflows.id, workflowRuns.workflowId))
    .where(eq(workflowRuns.id, runId));
  if (!run) throw new Error('Could not find the workspace for the claimed step.');

  const key = 'sem:ws:' + run.workspaceId;
  if ((await redis.eval(acquire, 1, key, token, limit, leaseMs)) !== 1) return undefined;
  return { key, token };
}

export async function renewWorkspaceSlot(redis: Redis, { key, token }: WorkspaceSlot) {
  return (await redis.eval(renew, 1, key, token, leaseMs)) === 1;
}

export async function releaseWorkspaceSlot(redis: Redis, { key, token }: WorkspaceSlot) {
  await redis.zrem(key, token);
}
