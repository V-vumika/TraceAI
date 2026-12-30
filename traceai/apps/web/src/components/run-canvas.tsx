'use client';

import { useEffect, useId, useMemo, useRef, useState } from 'react';
import {
  Background,
  Controls,
  MarkerType,
  ReactFlow,
  type Node,
  type NodeProps,
  type ReactFlowInstance,
} from '@xyflow/react';
import '@xyflow/react/dist/style.css';
import { WorkflowNodeCard, type WorkflowNodeData } from '@/components/workflow-node';
import { buildRunCanvasNodes, type RunGraph, type RunSnapshot } from '@/lib/run-stream';
import { cn } from '@/lib/utils';

export type InspectNode = (nodeId: string, trigger: HTMLButtonElement) => void;
export type RunCanvasFocus = { nodeId: string; focusButton?: boolean };
type RunCanvasNode = Node<
  WorkflowNodeData & { inspected: boolean; linked: boolean; onInspect: InspectNode },
  'workflow'
>;

function RunNode({ id, data }: NodeProps<RunCanvasNode>) {
  const description = useId();
  return (
    <div className={cn('relative rounded-lg', data.linked && 'ring-2 ring-primary ring-offset-2 ring-offset-background')}>
      <WorkflowNodeCard data={data} selected={data.inspected} />
      {data.linked && <span id={description} className="sr-only">Linked to the selected span</span>}
      <button
        type="button"
        className="nopan pointer-events-auto absolute inset-0 cursor-pointer rounded-lg focus-visible:outline-2 focus-visible:outline-primary"
        aria-label={`Inspect ${data.label || data.nodeType}, ${data.status}`}
        aria-expanded={data.inspected}
        aria-describedby={data.linked ? description : undefined}
        data-run-node={id}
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
  linkedNodeId,
  focusRequest,
  onInspect,
}: {
  graph: RunGraph;
  steps: RunSnapshot['steps'];
  inspectedNodeId: string | null;
  linkedNodeId: string | null;
  focusRequest: RunCanvasFocus | null;
  onInspect: InspectNode;
}) {
  const canvas = useRef<HTMLDivElement>(null);
  const [flow, setFlow] = useState<ReactFlowInstance<RunCanvasNode> | null>(null);
  const nodes = useMemo(
    () =>
      buildRunCanvasNodes(graph.nodes, steps).map((node): RunCanvasNode => ({
        ...node,
        data: { ...node.data, inspected: node.id === inspectedNodeId, linked: node.id === linkedNodeId, onInspect },
      })),
    [graph.nodes, steps, inspectedNodeId, linkedNodeId, onInspect],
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

  useEffect(() => {
    if (!flow || !focusRequest) return;
    const { nodeId, focusButton: shouldFocusButton = true } = focusRequest;
    let active = true;
    const focusButton = () => {
      if (active && shouldFocusButton) {
        canvas.current?.querySelector<HTMLButtonElement>(`button[data-run-node="${CSS.escape(nodeId)}"]`)?.focus();
      }
    };
    void flow.fitView({ nodes: [{ id: nodeId }], maxZoom: 1.25, padding: 0.45 }).then(focusButton, focusButton);
    return () => { active = false; };
  }, [flow, focusRequest]);

  return (
    <div ref={canvas} className="h-[65vh] min-h-80 max-h-[48rem] w-full" aria-label="Workflow run canvas">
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
        colorMode="light"
        minZoom={0.1}
        fitView
        onInit={setFlow}
      >
        <Background gap={16} />
        <Controls showInteractive={false} />
      </ReactFlow>
    </div>
  );
}
