import { z } from 'zod';
import { ApiError, apiFetch, openRunSocket } from './api';

export type RunGraph = {
  nodes: {
    id: string;
    position: { x: number; y: number };
    data: { nodeType: string; label?: string };
  }[];
  edges: { id: string; source: string; target: string; sourceHandle?: string | null }[];
};

export type RunStep = {
  id: string;
  nodeId: string;
  spanId?: string | null;
  iteration: number;
  status: string;
  attempt: number;
  output?: unknown;
  error?: unknown;
};
export type RunStepDetails = RunStep & {
  input: unknown;
  inputCaptured?: boolean | null;
  output: unknown;
  hasRecordedOutput?: boolean;
  logs: string[] | null;
  error: unknown;
  configuration?: { nodeType: string; config?: unknown; settings?: unknown };
};

export type RunSnapshot = {
  run: {
    id: string;
    workflowId: string;
    workspaceId?: string;
    hasRecordedOutput?: boolean;
    mode?: 'test' | 'production' | 'replay' | 'eval';
    status: string;
    finishedAt: string | null;
  };
  steps: RunStep[];
  replaySource?: { runId: string; stepId: string; nodeId: string; canApplyToDraft?: boolean };
  failedStepId?: string;
  graph?: RunGraph;
};

export function failedRunStep(snapshot: RunSnapshot) {
  if (snapshot.run.status !== 'failed') return;
  return snapshot.steps.find((step) => step.id === snapshot.failedStepId && step.status === 'failed')
    ?? snapshot.steps.findLast((step) => step.status === 'failed');
}

export type RunConnection = 'connecting' | 'live' | 'reconnecting';

export function latestRunSteps(steps: RunStep[]) {
  const latest = new Map<string, RunStep>();
  for (const step of steps) {
    const previous = latest.get(step.nodeId);
    if (!previous || step.iteration > previous.iteration) latest.set(step.nodeId, step);
  }
  return latest;
}

export function buildRunCanvasNodes(nodes: RunGraph['nodes'], steps: RunStep[]) {
  const latest = latestRunSteps(steps);
  return nodes.map((node) => ({
    ...node,
    type: 'workflow' as const,
    data: { ...node.data, status: latest.get(node.id)?.status ?? 'idle' },
  }));
}

type RunObserver = {
  snapshot: (snapshot: RunSnapshot) => void;
  connection: (state: RunConnection) => void;
  error: (error: ApiError) => void;
};

export function fetchRun(runId: string, signal: AbortSignal): Promise<RunSnapshot> {
  return apiFetch(`/api/v1/runs/${encodeURIComponent(runId)}`, { cache: 'no-store', signal });
}

export async function fetchRunStep(runId: string, stepId: string, signal: AbortSignal) {
  const { step } = await apiFetch<{ step: RunStepDetails }>(
    `/api/v1/runs/${encodeURIComponent(runId)}/steps/${encodeURIComponent(stepId)}`,
    { cache: 'no-store', signal },
  );
  return step;
}

const messageSchema = z.object({
  type: z.string(),
  runId: z.string().optional(),
  code: z.string().optional(),
});

function parseMessage(data: unknown) {
  if (typeof data !== 'string') return;
  try {
    return messageSchema.safeParse(JSON.parse(data)).data;
  } catch {
    return undefined;
  }
}

export function watchRun(
  runId: string,
  observer: RunObserver,
  { load, connect } = { load: fetchRun, connect: openRunSocket },
): () => void {
  let stopped = false;
  let attempt: AbortController;
  let retryTimer: ReturnType<typeof setTimeout> | undefined;
  let retryDelay = 1000;

  async function readSnapshot(signal: AbortSignal) {
    const snapshot = await load(runId, AbortSignal.any([signal, AbortSignal.timeout(15_000)]));
    if (!signal.aborted) observer.snapshot(snapshot);
  }

  function followSocket(controller: AbortController): Promise<void> {
    const { signal } = controller;
    return new Promise((resolve, reject) => {
      const socket = connect();
      let subscribed = false;
      let dirty = false;
      let reading = false;
      let finished = false;
      const deadline = setTimeout(() => finish(new Error('Run subscription timed out.')), 10_000);

      function stop() {
        finish();
      }

      function finish(error?: Error) {
        if (finished) return;
        finished = true;
        clearTimeout(deadline);
        signal.removeEventListener('abort', stop);
        controller.abort();
        socket.onopen = socket.onmessage = socket.onerror = socket.onclose = null;
        socket.close();
        if (error) reject(error);
        else resolve();
      }

      async function refresh() {
        if (reading) return;
        reading = true;
        try {
          while (dirty && !signal.aborted) {
            dirty = false;
            await readSnapshot(signal);
          }
          if (!signal.aborted) {
            retryDelay = 1000;
            observer.connection('live');
          }
        } catch (error) {
          finish(error instanceof Error ? error : new Error('Run state could not be loaded.'));
        } finally {
          reading = false;
        }
      }

      signal.addEventListener('abort', stop, { once: true });
      socket.onopen = () => socket.send(JSON.stringify({ type: 'subscribe', runId }));
      socket.onclose = socket.onerror = () => finish(new Error('Run connection closed.'));
      socket.onmessage = ({ data }) => {
        const message = parseMessage(data);
        if (!message || (message.runId && message.runId !== runId)) return;
        if (message.type === 'error') {
          finish(
            message.code === 'run_not_found'
              ? new ApiError(404, 'Run not found.')
              : new Error('Run subscription failed.'),
          );
          return;
        }
        if (message.runId !== runId) return;
        if (message.type === 'subscribed') {
          subscribed = true;
          clearTimeout(deadline);
        } else if (
          !subscribed ||
          (message.type !== 'step.updated' && message.type !== 'run.updated')
        ) {
          return;
        }

        // The subscription closes the gap after the initial read. Events are
        // change signals, since the protocol has no ordering key for merging deltas.
        dirty = true;
        void refresh();
      };
    });
  }

  async function start() {
    const controller = new AbortController();
    attempt = controller;
    try {
      await readSnapshot(controller.signal);
      if (!controller.signal.aborted) await followSocket(controller);
    } catch (error) {
      if (stopped) return;
      if (error instanceof ApiError && [400, 401, 403, 404].includes(error.status)) {
        observer.error(error);
        return;
      }
      observer.connection('reconnecting');
      retryTimer = setTimeout(() => void start(), retryDelay);
      retryDelay = Math.min(retryDelay * 2, 10_000);
    } finally {
      controller.abort();
    }
  }

  observer.connection('connecting');
  void start();
  return () => {
    stopped = true;
    clearTimeout(retryTimer);
    attempt.abort();
  };
}
