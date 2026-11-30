import {
  cancelRemainingSteps,
  lockRun,
  transitionRun,
  transitionStep,
  type RunTransaction,
} from '@traceai/db';
import { compileGraph, type CompiledGraph, type StepJob } from '@traceai/engine';
import { beforeEach, expect, it, vi } from 'vitest';
import { advance, type StepCompletion } from './advance';

vi.mock('@traceai/db', async () => {
  const { integer, pgTable, text } = await import('drizzle-orm/pg-core');
  return {
    lockRun: vi.fn(),
    transitionStep: vi.fn(),
    transitionRun: vi.fn(),
    cancelRemainingSteps: vi.fn(),
    stepRuns: pgTable('step_runs', {
      runId: text('run_id'),
      nodeId: text('node_id'),
      iteration: integer('iteration'),
      status: text('status'),
      branch: text('branch'),
    }),
  };
});

type Status = Parameters<typeof transitionStep>[2];

function step(nodeId: string, status: Status = 'pending', iteration = 0) {
  return { nodeId, status, iteration };
}

function edge(source: string, target: string, sourceHandle?: string) {
  return { id: `${source}-${target}`, source, target, sourceHandle };
}

function node(id: string, nodeType = 'delay', config = {}, settings = {}) {
  return { id, data: { nodeType, config, settings } };
}

const linear = compileGraph({
  nodes: [node('trigger', 'manual-trigger'), node('work'), node('child')],
  edges: [edge('trigger', 'work'), edge('work', 'child')],
});

function diamond(mode: 'all' | 'any', tolerateLeftFailure = false) {
  return compileGraph({
    nodes: [
      node('trigger', 'manual-trigger'),
      node('left', 'delay', {}, { continueOnError: tolerateLeftFailure }),
      node('right'),
      node('merge', 'merge', { mode }),
    ],
    edges: [
      edge('trigger', 'left'),
      edge('trigger', 'right'),
      edge('left', 'merge'),
      edge('right', 'merge'),
    ],
  });
}

const branched = compileGraph({
  nodes: [
    node('trigger', 'manual-trigger'),
    node('route', 'condition', { expression: 'true' }),
    node('left'),
    node('right'),
    node('tail'),
  ],
  edges: [
    edge('trigger', 'route'),
    edge('route', 'left', 'true'),
    edge('route', 'right', 'false'),
    edge('right', 'tail'),
  ],
});

const all = diamond('all');
const any = diamond('any');
const tolerant = diamond('all', true);
const success: StepCompletion = { status: 'success', output: 'result', logs: [], durationMs: 10 };
const failure: StepCompletion = {
  status: 'error',
  error: { code: 'internal', message: 'step failed', retryable: false },
  logs: [],
  durationMs: 10,
};

type Scenario = {
  name: string;
  graph?: CompiledGraph | null;
  finished: string;
  result?: StepCompletion;
  iteration?: number;
  steps?: ReturnType<typeof step>[];
  updated?: [nodeId: string, status: 'queued' | 'skipped'][];
  runStatus?: string | null;
  finishedRun?: 'failed' | 'succeeded';
  tolerated?: boolean;
  stale?: boolean;
  childWriteRejected?: boolean;
};

const cases: Scenario[] = [
  {
    name: 'queues the next step on a linear path',
    finished: 'work',
    steps: [step('child')],
    updated: [['child', 'queued']],
  },
  {
    name: 'queues the selected branch and skips the other branch and its descendants',
    graph: branched,
    finished: 'route',
    result: { ...success, branch: 'true' },
    steps: [step('left'), step('right'), step('tail')],
    updated: [
      ['left', 'queued'],
      ['right', 'skipped'],
      ['tail', 'skipped'],
    ],
  },
  {
    name: 'succeeds when the last steps are skipped',
    graph: branched,
    finished: 'route',
    result: { ...success, branch: 'unused' },
    steps: [step('left'), step('right'), step('tail')],
    updated: [
      ['left', 'skipped'],
      ['right', 'skipped'],
      ['tail', 'skipped'],
    ],
    finishedRun: 'succeeded',
  },
  {
    name: 'keeps merge all pending while another parent is running',
    graph: all,
    finished: 'left',
    steps: [step('right', 'running'), step('merge')],
  },
  {
    name: 'queues merge all when the last parent succeeds',
    graph: all,
    finished: 'left',
    steps: [step('right', 'succeeded'), step('merge')],
    updated: [['merge', 'queued']],
  },
  {
    name: 'queues merge all when the other parent was skipped',
    graph: all,
    finished: 'left',
    steps: [step('right', 'skipped'), step('merge')],
    updated: [['merge', 'queued']],
  },
  {
    name: 'queues merge any on its first successful parent',
    graph: any,
    finished: 'left',
    steps: [step('right', 'running'), step('merge')],
    updated: [['merge', 'queued']],
  },
  {
    name: 'keeps an already queued merge when its second parent completes',
    graph: any,
    finished: 'right',
    steps: [step('left', 'succeeded'), step('merge', 'queued')],
  },
  {
    name: 'never uses a successful parent from another iteration',
    graph: all,
    finished: 'left',
    iteration: 1,
    steps: [step('right', 'succeeded'), step('merge'), step('merge', 'pending', 1)],
  },
  {
    name: 'queues only the child from the completed step iteration',
    finished: 'work',
    iteration: 1,
    steps: [step('child'), step('child', 'pending', 1)],
    updated: [['child', 'queued']],
  },
  {
    name: 'does not enqueue a child when its guarded write fails',
    finished: 'work',
    steps: [step('child')],
    updated: [['child', 'queued']],
    childWriteRejected: true,
  },
  {
    name: 'ignores a duplicate completion before scanning or writing children',
    finished: 'work',
    stale: true,
    steps: [step('child')],
  },
  {
    name: 'ignores a completion for a missing run',
    finished: 'work',
    runStatus: null,
  },
  {
    name: 'records a late result without scheduling from a cancelled run',
    finished: 'work',
    runStatus: 'cancelled',
    steps: [step('child')],
  },
  {
    name: 'fails the run and cancels remaining work on an unhandled failure',
    finished: 'work',
    result: failure,
    steps: [step('child')],
    finishedRun: 'failed',
  },
  {
    name: 'keeps a tolerated failure as output and queues work that depends on it',
    graph: tolerant,
    finished: 'left',
    result: failure,
    tolerated: true,
    steps: [step('right', 'succeeded'), step('merge')],
    updated: [['merge', 'queued']],
  },
  {
    name: 'keeps the run open while another iteration is waiting',
    finished: 'child',
    steps: [step('child', 'waiting', 1)],
  },
  {
    name: 'finishes the run when the final iteration is terminal',
    finished: 'child',
    iteration: 1,
    steps: [step('child', 'succeeded')],
    finishedRun: 'succeeded',
  },
  {
    name: 'finishes a legacy run with no graph when all its steps are terminal',
    graph: null,
    finished: 'child',
    finishedRun: 'succeeded',
  },
];

beforeEach(() => vi.resetAllMocks());

it.each(cases)('$name', async (scenario) => {
  const {
    graph = linear,
    finished,
    result = success,
    iteration = 0,
    steps = [],
    updated = [],
    runStatus = 'running',
    finishedRun,
    tolerated,
    stale,
    childWriteRejected,
  } = scenario;
  const runId = 'run';
  const job: StepJob = { runId, nodeId: finished, iteration, attempt: 1 };
  const persistedStatus = result.status === 'success' ? 'succeeded' : 'failed';
  const branch = result.status === 'success' ? (result.branch ?? null) : null;
  const rows = [
    { ...step(finished, persistedStatus, iteration), branch },
    ...steps.map((item) => ({ ...item, branch: null })),
  ];
  const select = vi.fn(() => ({ from: () => ({ where: async () => rows }) }));
  const tx = { select } as unknown as RunTransaction;

  vi.mocked(lockRun).mockResolvedValue(runStatus === null ? undefined : { status: runStatus });
  const persisted = {} as NonNullable<Awaited<ReturnType<typeof transitionStep>>>;
  const writes = vi.mocked(transitionStep).mockResolvedValue(persisted);
  if (stale) writes.mockResolvedValueOnce(undefined);
  if (childWriteRejected) writes.mockResolvedValueOnce(persisted).mockResolvedValueOnce(undefined);

  const ready = await advance(tx, job, graph ?? undefined, result);
  expect(lockRun).toHaveBeenCalledExactlyOnceWith(tx, runId);
  const payload =
    result.status === 'success'
      ? { output: result.output, branch }
      : { error: result.error, branch, output: tolerated ? { error: result.error } : undefined };
  const childWrites = updated.map(([nodeId, status]) => [
    tx,
    { ...job, nodeId },
    'pending',
    status,
  ]);
  expect(writes.mock.calls).toEqual(
    runStatus === null ? [] : [[tx, job, 'running', persistedStatus, payload], ...childWrites],
  );
  expect(select).toHaveBeenCalledTimes(runStatus === 'running' && !stale ? 1 : 0);
  expect(ready).toEqual(
    childWriteRejected
      ? []
      : updated.filter(([, status]) => status === 'queued').map(([nodeId]) => ({ ...job, nodeId })),
  );
  expect(vi.mocked(transitionRun).mock.calls).toEqual(
    finishedRun ? [[tx, runId, 'running', finishedRun]] : [],
  );
  expect(vi.mocked(cancelRemainingSteps).mock.calls).toEqual(
    finishedRun === 'failed' ? [[tx, runId]] : [],
  );
});
