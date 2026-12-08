'use client';

import { useMemo } from 'react';
import {
  Background,
  Controls,
  MarkerType,
  ReactFlow,
  type Node,
  type NodeProps,
} from '@xyflow/react';
import '@xyflow/react/dist/style.css';
import { WorkflowNodeCard, type WorkflowNodeData } from '@/components/workflow-node';
import { buildRunCanvasNodes, type RunGraph, type RunSnapshot } from '@/lib/run-stream';

export type InspectNode = (nodeId: string, trigger: HTMLButtonElement) => void;
type RunCanvasNode = Node<
  WorkflowNodeData & { inspected: boolean; onInspect: InspectNode },
  'workflow'
>;

function RunNode({ id, data }: NodeProps<RunCanvasNode>) {
  return (
    <div className="relative">
      <WorkflowNodeCard data={data} selected={data.inspected} />
      <button
        type="button"
        className="nopan absolute inset-0 cursor-pointer rounded-lg focus-visible:outline-2 focus-visible:outline-primary"
        aria-label={`Inspect ${data.label || data.nodeType}, ${data.status}`}
        aria-expanded={data.inspected}
        onClick={(event) => data.onInspect(id, event.currentTarget)}
      />
    </div>
  );
}

const nodeTypes = { workflow: RunNode };

export function RunCanvas({
  graph,
  steps,
  inspectedNodeId,
  onInspect,
}: {
  graph: RunGraph;
  steps: RunSnapshot['steps'];
  inspectedNodeId: string | null;
  onInspect: InspectNode;
}) {
  const nodes = useMemo(
    () =>
      buildRunCanvasNodes(graph.nodes, steps).map((node): RunCanvasNode => ({
        ...node,
        data: { ...node.data, inspected: node.id === inspectedNodeId, onInspect },
      })),
    [graph.nodes, steps, inspectedNodeId, onInspect],
  );
  const edges = useMemo(
    () =>
      graph.edges.map((edge) => ({
        id: edge.id,
        source: edge.source,
        target: edge.target,
        label: edge.sourceHandle ?? undefined,
        markerEnd: { type: MarkerType.ArrowClosed },
      })),
    [graph.edges],
  );

  return (
    <div className="h-[65vh] min-h-80 max-h-[48rem] w-full" aria-label="Workflow run canvas">
      <ReactFlow
        nodes={nodes}
        edges={edges}
        nodeTypes={nodeTypes}
        nodesDraggable={false}
        nodesConnectable={false}
        edgesReconnectable={false}
        elementsSelectable={false}
        nodesFocusable={false}
        deleteKeyCode={null}
        colorMode="system"
        minZoom={0.1}
        fitView
      >
        <Background gap={16} />
        <Controls showInteractive={false} />
      </ReactFlow>
    </div>
  );
}
