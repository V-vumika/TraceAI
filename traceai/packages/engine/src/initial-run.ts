import { getNodeDefinition, type Graph } from '@traceai/nodes';
import { compileGraph, GraphCompilationError } from './compiler';
import { nextPendingStatus } from './scheduling';

export type RunTriggerType = 'manual-trigger' | 'webhook-trigger' | 'schedule-trigger';

export function selectRunTrigger(graph: Graph, triggerType?: RunTriggerType) {
  const triggers = graph.nodes.filter(
    ({ data }) =>
      typeof data.nodeType === 'string' &&
      getNodeDefinition(data.nodeType)?.category === 'Triggers',
  );
  const [trigger] = triggers;
  if (!trigger || triggers.length !== 1 || (triggerType && trigger.data.nodeType !== triggerType)) {
    const label = triggerType?.replace('-', ' ');
    throw new GraphCompilationError([
      {
        code: 'no-trigger',
        message: label
          ? `The workflow must have one trigger, a ${label}.`
          : 'The workflow must have exactly one trigger.',
        nodeIds: triggers.map(({ id }) => id),
        edgeIds: [],
      },
    ]);
  }
  return trigger;
}

export function planInitialSteps(graph: Graph, triggerType?: RunTriggerType) {
  const compiled = compileGraph(graph);
  const trigger = selectRunTrigger(graph, triggerType);
  const completedSteps = new Map([[trigger.id, { status: 'succeeded', branch: null }]]);
  return compiled.topologicalOrder.map((nodeId) => ({
    nodeId,
    status:
      nodeId === trigger.id
        ? ('succeeded' as const)
        : nextPendingStatus(compiled, nodeId, completedSteps),
  }));
}

export function planEvalSteps(graph: Graph, nodeId: string | null) {
  if (nodeId === null) return planInitialSteps(graph);
  const compiled = compileGraph(graph);
  if (!compiled.topologicalOrder.includes(nodeId)) return [];
  const trigger = selectRunTrigger(graph);
  return [{ nodeId, status: nodeId === trigger.id ? 'succeeded' as const : 'queued' as const }];
}
