import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { ApiError } from './api';
import { buildRunCanvasNodes, failedRunStep, watchRun, type fetchRun, type RunSnapshot } from './run-stream';

const runId = '4f6272e1-758a-4cac-983c-62988feaebcd';
const snapshot = (status: string): RunSnapshot => ({
  run: { id: runId, workflowId: 'workflow', status, finishedAt: null },
  steps: [],
});

it('prefers the API-selected failed attempt and falls back to a recorded failure for older snapshots', () => {
  const selected = { id: 'selected', nodeId: 'llm', iteration: 1, status: 'failed', attempt: 2 };
  const later = { id: 'later', nodeId: 'http', iteration: 2, status: 'failed', attempt: 1 };
  const retrying = { ...later, id: 'retrying', status: 'retrying' };
  const failed = { ...snapshot('failed'), steps: [selected, later, retrying] };
  expect(failedRunStep({ ...failed, failedStepId: selected.id })).toBe(selected);
  expect(failedRunStep({ ...failed, failedStepId: retrying.id })).toBe(later);
  expect(failedRunStep({ ...snapshot('succeeded'), steps: [selected] })).toBeUndefined();
  expect(failedRunStep({ ...snapshot('failed'), steps: [retrying] })).toBeUndefined();
});

it('updates canvas badges from the newest iteration and leaves missing steps idle', () => {
  const nodes = ['condition', 'branch', 'unstarted'].map((id) => ({
    id,
    position: { x: 0, y: 0 },
    data: { nodeType: 'condition' },
  }));
  const steps = [
    { id: 'newer', nodeId: 'condition', iteration: 2, status: 'waiting', attempt: 1 },
    { id: 'older', nodeId: 'condition', iteration: 1, status: 'succeeded', attempt: 2 },
    { id: 'skipped', nodeId: 'branch', iteration: 2, status: 'skipped', attempt: 1 },
  ];
  expect(buildRunCanvasNodes(nodes, steps).map((node) => node.data.status)).toEqual([
    'waiting',
    'skipped',
    'idle',
  ]);
  const updated = [
    ...steps,
    {
      id: 'latest',
      nodeId: 'condition',
      iteration: 3,
      status: 'running',
      attempt: 1,
    },
  ];
  expect(buildRunCanvasNodes(nodes, updated).map((node) => node.data.status)).toEqual([
    'running',
    'skipped',
    'idle',
  ]);
  expect(nodes[0]?.data).toEqual({ nodeType: 'condition' });
});

class Socket {
  onopen: (() => void) | null = null;
  onclose: (() => void) | null = null;
  onerror: (() => void) | null = null;
  onmessage: ((event: { data: string }) => void) | null = null;
  send = vi.fn();
  close = vi.fn();

  message(type: string, id = runId) {
    this.onmessage?.({ data: JSON.stringify({ type, runId: id, status: 'queued' }) });
  }
}

const observer = {
  snapshot: vi.fn(),
  connection: vi.fn(),
  error: vi.fn(),
};
let stop: (() => void) | undefined;

beforeEach(() => {
  vi.useFakeTimers();
  vi.clearAllMocks();
});

afterEach(() => {
  stop?.();
  vi.useRealTimers();
});

it('loads REST first and catches up after subscribing, then coalesces live changes', async () => {
  const first = Promise.withResolvers<RunSnapshot>();
  const catchUp = Promise.withResolvers<RunSnapshot>();
  const socket = new Socket();
  const connect = vi.fn(() => socket as unknown as WebSocket);
  const load = vi
    .fn<typeof fetchRun>()
    .mockReturnValueOnce(first.promise)
    .mockReturnValueOnce(catchUp.promise)
    .mockResolvedValue(snapshot('succeeded'));
  stop = watchRun(runId, observer, { load, connect });
  expect(load).toHaveBeenCalledTimes(1);
  expect(connect).not.toHaveBeenCalled();

  first.resolve(snapshot('queued'));
  await vi.advanceTimersByTimeAsync(0);
  expect(observer.snapshot).toHaveBeenLastCalledWith(snapshot('queued'));
  socket.onopen?.();
  expect(socket.send).toHaveBeenCalledWith(JSON.stringify({ type: 'subscribe', runId }));
  socket.message('run.updated');
  expect(load).toHaveBeenCalledTimes(1);
  socket.message('subscribed');
  socket.message('run.updated');
  socket.message('step.updated');
  expect(load).toHaveBeenCalledTimes(2);

  catchUp.resolve(snapshot('running'));
  await vi.advanceTimersByTimeAsync(0);
  expect(load).toHaveBeenCalledTimes(3);
  expect(observer.snapshot.mock.calls).toEqual([
    [snapshot('queued')],
    [snapshot('running')],
    [snapshot('succeeded')],
  ]);
  expect(observer.connection).toHaveBeenLastCalledWith('live');
  socket.message('run.updated', 'another-run');
  expect(load).toHaveBeenCalledTimes(3);
});

it('reconnects with a fresh REST snapshot and discards a late response from the old socket', async () => {
  const late = Promise.withResolvers<RunSnapshot>();
  const previous = new Socket();
  const current = new Socket();
  const connect = vi
    .fn<() => WebSocket>()
    .mockReturnValueOnce(previous as unknown as WebSocket)
    .mockReturnValueOnce(current as unknown as WebSocket);
  const load = vi
    .fn()
    .mockResolvedValueOnce(snapshot('running'))
    .mockReturnValueOnce(late.promise)
    .mockResolvedValue(snapshot('succeeded'));
  stop = watchRun(runId, observer, { load, connect });
  await vi.advanceTimersByTimeAsync(0);
  previous.message('subscribed');
  previous.onclose?.();
  expect(previous.close).toHaveBeenCalledTimes(1);
  expect(load.mock.calls[1]?.[1].aborted).toBe(true);
  await vi.advanceTimersByTimeAsync(1000);
  expect(connect).toHaveBeenCalledTimes(2);
  expect(observer.snapshot).toHaveBeenLastCalledWith(snapshot('succeeded'));
  current.message('subscribed');
  late.resolve(snapshot('queued'));
  await vi.advanceTimersByTimeAsync(0);
  expect(observer.snapshot).not.toHaveBeenCalledWith(snapshot('queued'));
  expect(observer.connection).toHaveBeenLastCalledWith('live');
  stop();
  await vi.advanceTimersByTimeAsync(20_000);
  expect(current.close).toHaveBeenCalledTimes(1);
  expect(connect).toHaveBeenCalledTimes(2);
});

it('stops when REST rejects the current session', async () => {
  const denied = new ApiError(401, 'Session expired');
  const load = vi.fn().mockRejectedValue(denied);
  const connect = vi.fn();
  stop = watchRun(runId, observer, { load, connect });
  await vi.advanceTimersByTimeAsync(20_000);
  expect(observer.error).toHaveBeenCalledExactlyOnceWith(denied);
  expect(load).toHaveBeenCalledTimes(1);
  expect(connect).not.toHaveBeenCalled();
});
