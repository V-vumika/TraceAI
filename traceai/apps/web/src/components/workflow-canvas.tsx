'use client';

import { useCallback, useEffect, type DragEvent } from 'react';
import {
  Background,
  Controls,
  MiniMap,
  Panel,
  ReactFlow,
  ReactFlowProvider,
  useReactFlow,
  type Connection,
  type Edge,
  type OnConnectEnd,
  type OnSelectionChangeParams,
} from '@xyflow/react';
import '@xyflow/react/dist/style.css';
import { ProblemsList } from '@/components/problems-list';
import { WorkflowNode } from '@/components/workflow-node';
import { getConnectionError } from '@traceai/nodes';
import { NODE_DRAG_TYPE, nodeCatalog } from '@/lib/node-catalog';
import { useGraphStore } from '@/stores/graph-store';

const GRID = 16;
const deleteKeys = ['Delete', 'Backspace'];

const nodeTypes = { workflow: WorkflowNode };

function isTypingTarget(target: EventTarget | null) {
  if (!(target instanceof HTMLElement)) return false;
  return (
    target.tagName === 'INPUT' ||
    target.tagName === 'TEXTAREA' ||
    target.isContentEditable
  );
}

function Canvas() {
  const { screenToFlowPosition } = useReactFlow();

  const nodes = useGraphStore((state) => state.nodes);
  const edges = useGraphStore((state) => state.edges);
  const selectedNodeIds = useGraphStore((state) => state.selectedNodeIds);
  const onNodesChange = useGraphStore((state) => state.onNodesChange);
  const onEdgesChange = useGraphStore((state) => state.onEdgesChange);
  const onConnect = useGraphStore((state) => state.onConnect);
  const setSelection = useGraphStore((state) => state.setSelection);
  const selectAll = useGraphStore((state) => state.selectAll);
  const duplicateSelected = useGraphStore((state) => state.duplicateSelected);
  const addNode = useGraphStore((state) => state.addNode);

  const handleSelectionChange = useCallback(
    ({ nodes: selected }: OnSelectionChangeParams) => {
      setSelection(selected.map((node) => node.id));
    },
    [setSelection],
  );

  const isValidConnection = useCallback((connection: Connection | Edge) => {
    const { nodes: currentNodes, edges: currentEdges } =
      useGraphStore.getState();
    return getConnectionError(connection, currentNodes, currentEdges) === null;
  }, []);

  // React Flow only calls onConnect when the drag ends near a handle.
  const handleConnectEnd: OnConnectEnd = (event, { fromHandle, toHandle, isValid }) => {
    if (isValid || toHandle || fromHandle?.type !== 'source') return;

    const point = 'changedTouches' in event ? event.changedTouches[0] : event;
    if (!point) return;
    const node = document.elementFromPoint(point.clientX, point.clientY)?.closest('.react-flow__node');
    const target = node?.querySelector<HTMLElement>('.react-flow__handle.target.connectable.connectableend');
    if (!target?.dataset.nodeid) return;

    const connection = {
      source: fromHandle.nodeId,
      sourceHandle: fromHandle.id ?? null,
      target: target.dataset.nodeid,
      targetHandle: target.dataset.handleid ?? null,
    };
    if (isValidConnection(connection)) onConnect(connection);
  };

  function handleDragOver(event: DragEvent<HTMLDivElement>) {
    event.preventDefault();
    event.dataTransfer.dropEffect = 'move';
  }

  function handleDrop(event: DragEvent<HTMLDivElement>) {
    event.preventDefault();

    const type = event.dataTransfer.getData(NODE_DRAG_TYPE);
    if (!type) return;

    const item = nodeCatalog.find((entry) => entry.type === type);
    if (!item) return;

    const position = screenToFlowPosition({
      x: event.clientX,
      y: event.clientY,
    });

    addNode(item, {
      x: Math.round(position.x / GRID) * GRID,
      y: Math.round(position.y / GRID) * GRID,
    });
  }

  useEffect(() => {
    function handleKeyDown(event: KeyboardEvent) {
      if (isTypingTarget(event.target)) return;
      if (!(event.ctrlKey || event.metaKey)) return;

      const key = event.key.toLowerCase();

      if (key === 'a') {
        event.preventDefault();
        selectAll();
      }

      if (key === 'd') {
        event.preventDefault();
        duplicateSelected();
      }
    }

    window.addEventListener('keydown', handleKeyDown);
    return () => window.removeEventListener('keydown', handleKeyDown);
  }, [selectAll, duplicateSelected]);

  return (
    <div className="h-full w-full">
      <ReactFlow
        deleteKeyCode={deleteKeys}
        nodes={nodes}
        edges={edges}
        nodeTypes={nodeTypes}
        onNodesChange={onNodesChange}
        onEdgesChange={onEdgesChange}
        onConnect={onConnect}
        onConnectEnd={handleConnectEnd}
        isValidConnection={isValidConnection}
        onSelectionChange={handleSelectionChange}
        onDragOver={handleDragOver}
        onDrop={handleDrop}
        snapToGrid
        snapGrid={[GRID, GRID]}
        colorMode="light"
        fitView
      >
        <Background gap={GRID} />
        <Controls />
        <MiniMap pannable zoomable />
        <ProblemsList />
        <Panel position="top-left">
          <div className="space-y-1 rounded-lg border bg-card px-3 py-2 text-sm shadow-md">
            <p className="font-mono text-xs">
              {nodes.length} nodes · {edges.length} edges ·{' '}
              {selectedNodeIds.length} selected
            </p>
            <p className="text-xs text-muted-foreground">
              Del: delete · Ctrl+A: select all · Ctrl+D: duplicate
            </p>
          </div>
        </Panel>
      </ReactFlow>
    </div>
  );
}

export function WorkflowCanvas() {
  return (
    <ReactFlowProvider>
      <Canvas />
    </ReactFlowProvider>
  );
}
