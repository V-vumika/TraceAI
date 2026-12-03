import { Redis } from 'ioredis';
import { stepRedisConnection, type CompiledGraph, type Dependency } from '@traceai/engine';

const ttlSeconds = 60 * 60;
const revisionField = 'revision-v3';
const graphField = 'compiled-v3';

export function createGraphRedis(env: NodeJS.ProcessEnv) {
  const connection = stepRedisConnection(env);
  // Redis calls are bounded. In particular, a timed-out permit request must not replay on reconnect.
  const options = {
    enableOfflineQueue: false,
    autoResendUnfulfilledCommands: false,
    commandTimeout: 2500,
    connectTimeout: 3000,
  };
  return connection.url
    ? new Redis(connection.url, options)
    : new Redis({ ...connection, ...options });
}

function stringList(value: unknown): value is string[] {
  return Array.isArray(value) && value.every((item) => typeof item === 'string');
}

function isDependency(value: unknown): value is Dependency {
  return (
    typeof value === 'object' &&
    value !== null &&
    'source' in value &&
    typeof value.source === 'string' &&
    'sourceHandle' in value &&
    (value.sourceHandle === null || typeof value.sourceHandle === 'string')
  );
}

function unpack(payload: string): CompiledGraph | undefined {
  const entries: unknown = JSON.parse(payload);
  if (!Array.isArray(entries) || entries.length === 0) return;
  const topologicalOrder: string[] = [];
  const parents = new Map<string, string[]>();
  const children = new Map<string, string[]>();
  const dependencies = new Map<string, Dependency[]>();
  const mergeAny = new Set<string>();
  const continueOnError = new Set<string>();
  for (const entry of entries) {
    if (!Array.isArray(entry)) return;
    const [id, incoming, outgoing, edges, waitForAny, tolerateFailure] = entry;
    if (
      typeof id !== 'string' ||
      parents.has(id) ||
      !stringList(incoming) ||
      !stringList(outgoing) ||
      !Array.isArray(edges) ||
      !edges.every(isDependency) ||
      typeof waitForAny !== 'boolean' ||
      typeof tolerateFailure !== 'boolean'
    )
      return;
    topologicalOrder.push(id);
    parents.set(id, incoming);
    children.set(id, outgoing);
    dependencies.set(id, edges);
    if (waitForAny) mergeAny.add(id);
    if (tolerateFailure) continueOnError.add(id);
  }
  return { topologicalOrder, parents, children, dependencies, mergeAny, continueOnError };
}

type LoadedGraph = { revision: string; graph: CompiledGraph };

export async function cachedGraph(
  redis: Redis,
  versionId: string,
  revision: string | undefined,
  load: () => Promise<LoadedGraph | undefined>,
): Promise<CompiledGraph> {
  const key = 'graph:' + versionId;
  if (revision !== undefined) {
    try {
      const [storedRevision, payload] = await redis.hmget(key, revisionField, graphField);
      if (storedRevision === revision && payload) {
        const graph = unpack(payload);
        if (graph) return graph;
      }
    } catch {
      // Redis errors and unreadable cache entries are misses.
    }
    const current = await load();
    if (current) {
      const { graph } = current;
      const entries = graph.topologicalOrder.map((id) => [
        id,
        graph.parents.get(id),
        graph.children.get(id),
        graph.dependencies.get(id),
        graph.mergeAny.has(id),
        graph.continueOnError.has(id),
      ]);
      // Publish the value and expiry together. The graph is usable even if Redis goes away.
      await redis
        .multi()
        .hset(key, revisionField, current.revision, graphField, JSON.stringify(entries))
        .expire(key, ttlSeconds)
        .exec()
        .catch(() => undefined);
      return graph;
    }
  }
  await redis.del(key).catch(() => undefined);
  throw new Error('Workflow version ' + versionId + ' does not exist.');
}
