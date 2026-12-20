import { isSelectedEdge } from './scheduling';

type OutputEdge = { source: string; target: string; sourceHandle?: string | null };

function isOutputEdge(value: unknown): value is OutputEdge {
  if (typeof value !== 'object' || value === null) return false;
  const { source, target, sourceHandle } = value as Partial<Record<keyof OutputEdge, unknown>>;
  return typeof source === 'string' && typeof target === 'string'
    && (sourceHandle == null || typeof sourceHandle === 'string');
}

type CompletedStep = {
  nodeId: string;
  status: string;
  branch: string | null;
  output: unknown;
  hasOutput: boolean;
};

export function selectRunOutput(edges: unknown, completed: readonly CompletedStep[]) {
  if (!Array.isArray(edges) || !edges.every(isOutputEdge)) {
    return completed.find((step) => step.hasOutput)?.output;
  }

  const latest = new Map<string, CompletedStep>();
  // Callers order the latest result first for each node.
  for (const step of completed) {
    if (!latest.has(step.nodeId)) latest.set(step.nodeId, step);
  }
  const upstream = new Set<string>();
  for (const edge of edges) {
    const source = latest.get(edge.source);
    if (source && latest.has(edge.target) && isSelectedEdge(edge.sourceHandle ?? null, source)) {
      upstream.add(edge.source);
    }
  }
  const results = [...latest.values()].filter((step) => step.hasOutput && !upstream.has(step.nodeId));
  if (results.length <= 1) return results[0]?.output;
  return Object.fromEntries(results.map(({ nodeId, output }) => [nodeId, output]));
}
