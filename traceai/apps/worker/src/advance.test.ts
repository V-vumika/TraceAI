import {
  cancelRemainingSteps,
  lockRun,
  transitionRun,
  transitionStep,
  type RunTransaction,
} from '@traceai/db';
import { compileGraph, type CompiledGraph, type StepJob } from '@traceai/engine';
import * as fc from 'fast-check';
import { beforeEach, expect, it, vi } from 'vitest';
import { advance, type StepCompletion } from './advance';

vi.mock('@traceai/db', async () => {
  const { integer, pgTable, text, timestamp } = await import('drizzle-orm/pg-core');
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
      resumeAt: timestamp('resume_at'),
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
const persisted = {} as NonNullable<Awaited<ReturnType<typeof transitionStep>>>;

type Scenario = {
  name: string;
  graph?: CompiledGraph | null;
  finished: string;
  result?: Exclude<StepCompletion, { status: 'waiting' }>;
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
  const persistedStatus =
    runStatus === 'cancelled' ? 'cancelled' : result.status === 'success' ? 'succeeded' : 'failed';
  const branch = result.status === 'success' ? (result.branch ?? null) : null;
  const rows = [
    { ...step(finished, persistedStatus, iteration), branch },
    ...steps.map((item) => ({ ...item, branch: null })),
  ];
  const select = vi.fn(() => ({ from: () => ({ where: async () => rows }) }));
  const tx = { select } as unknown as RunTransaction;

  vi.mocked(lockRun).mockResolvedValue(
    runStatus === null ? undefined : { status: runStatus, maxDurationMs: null, isSingleStepReplay: false, evalNodeId: null },
  );
  const writes = vi.mocked(transitionStep).mockResolvedValue(persisted);
  if (stale) writes.mockResolvedValueOnce(undefined);
  if (childWriteRejected) writes.mockResolvedValueOnce(persisted).mockResolvedValueOnce(undefined);

  const ready = await advance(tx, job, graph ?? undefined, result);
  expect(lockRun).toHaveBeenCalledExactlyOnceWith(tx, runId);
  const payload =
    runStatus === 'cancelled'
      ? {
          output: result.status === 'success' ? result.output : undefined,
          branch: null,
          error: null,
        }
      : result.status === 'success'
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

it('queues each eligible node once and completes generated DAGs', async () => {
  const choices = fc.array(
    fc.record({
      parentChoices: fc.array(fc.nat(7), { minLength: 1, maxLength: 3 }),
      mode: fc.constantFrom('all' as const, 'any' as const),
      nextJob: fc.nat(7),
    }),
    { minLength: 1, maxLength: 8 },
  );

  await fc.assert(
    fc.asyncProperty(choices, async (generated) => {
      vi.resetAllMocks();
      const id = (index: number) => (index === 0 ? 'trigger' : `step-${index}`);
      // Each parent is earlier in the list, so every generated node is reachable and acyclic.
      const model = generated.map(({ parentChoices, mode }, index) => ({
        nodeId: id(index + 1),
        mode,
        parents: [...new Set(parentChoices.map((choice) => id(choice % (index + 1))))],
      }));
      const graph = compileGraph({
        nodes: [
          node('trigger', 'manual-trigger'),
          ...model.map(({ nodeId, mode }) => node(nodeId, 'merge', { mode })),
        ],
        edges: model.flatMap(({ nodeId, parents }) =>
          parents.map((parent) => edge(parent, nodeId)),
        ),
      });
      const rows = new Map(
        [step('trigger', 'queued'), ...model.map(({ nodeId }) => step(nodeId))].map((row) => [
          row.nodeId,
          { ...row, branch: null },
        ]),
      );
      const tx = {
        select: () => ({
          from: () => ({ where: async () => [...rows.values()].map((row) => ({ ...row })) }),
        }),
      } as unknown as RunTransaction;
      let runStatus = 'running';
      vi.mocked(lockRun).mockImplementation(async () => ({
        status: runStatus,
        maxDurationMs: null,
        isSingleStepReplay: false,
        evalNodeId: null,
      }));
      vi.mocked(transitionStep).mockImplementation(async (_tx, job, from, to) => {
        const row = rows.get(job.nodeId);
        if (!row || row.iteration !== job.iteration || row.status !== from) return undefined;
        row.status = to;
        return persisted;
      });
      vi.mocked(transitionRun).mockImplementation(async (_tx, _runId, from, to) => {
        if (runStatus === from) runStatus = to;
        return undefined;
      });

      const jobFor = (nodeId: string): StepJob => ({
        runId: 'run',
        nodeId,
        iteration: 0,
        attempt: 1,
      });
      const queue = [jobFor('trigger')];
      const scheduled = new Set(['trigger']);
      const completed = new Set<string>();
      for (const nextJob of [0, ...generated.map((entry) => entry.nextJob)]) {
        const [current] = queue.splice(nextJob % queue.length, 1);
        if (!current) throw new Error('The run stopped with incomplete steps.');
        const row = rows.get(current.nodeId);
        if (!row || row.status !== 'queued')
          throw new Error('The scheduler returned an invalid job.');
        row.status = 'running';

        const ready = await advance(tx, current, graph, success);
        completed.add(current.nodeId);
        const expected = model.filter(({ nodeId, mode, parents }) => {
          if (scheduled.has(nodeId)) return false;
          return mode === 'any'
            ? parents.some((parent) => completed.has(parent))
            : parents.every((parent) => completed.has(parent));
        });
        expect(ready).toHaveLength(expected.length);
        expect(ready).toEqual(expect.arrayContaining(expected.map(({ nodeId }) => jobFor(nodeId))));
        for (const { nodeId } of expected) scheduled.add(nodeId);
        queue.push(...ready);

        expect(runStatus).toBe(completed.size === rows.size ? 'succeeded' : 'running');
        expect(await advance(tx, current, graph, success)).toEqual([]);
      }

      expect(queue).toEqual([]);
      expect(completed.size).toBe(rows.size);
      expect([...rows.values()].every(({ status }) => status === 'succeeded')).toBe(true);
      expect(transitionRun).toHaveBeenCalledExactlyOnceWith(tx, 'run', 'running', 'succeeded');
      expect(cancelRemainingSteps).not.toHaveBeenCalled();
    }),
    { seed: 63, numRuns: 150 },
  );
});
