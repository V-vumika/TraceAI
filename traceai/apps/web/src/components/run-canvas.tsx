'use client';

import { useMemo } from 'react';
import { Background, Controls, MarkerType, ReactFlow, type NodeProps } from '@xyflow/react';
import '@xyflow/react/dist/style.css';
import { WorkflowNodeCard, type WorkflowNodeType } from '@/components/workflow-node';
import { buildRunCanvasNodes, type RunGraph, type RunSnapshot } from '@/lib/run-stream';

function RunNode({ data }: NodeProps<WorkflowNodeType>) {
  return <WorkflowNodeCard data={data} />;
}

const nodeTypes = { workflow: RunNode };

export function RunCanvas({ graph, steps }: { graph: RunGraph; steps: RunSnapshot['steps'] }) {
  const nodes = useMemo(() => buildRunCanvasNodes(graph.nodes, steps), [graph.nodes, steps]);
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
