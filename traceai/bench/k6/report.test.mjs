import { expect, it } from 'vitest';
import { scheduling, summarize } from './report.cjs';

function snapshot(small, large, total) {
  return [
    ['0.05', small],
    ['0.1', large],
    ['+Inf', total],
  ]
    .map(
      ([limit, count]) => 'engine_scheduling_latency_seconds_bucket{le="' + limit + '"} ' + count,
    )
    .join('\n');
}

it('subtracts previous work and keeps overflow and empty samples explicit', () => {
  const before = snapshot(20, 30, 40);
  expect(scheduling(before, snapshot(30, 49, 60))).toEqual({
    samples: 20,
    upperMs: { p50: 50, p95: 100, p99: null },
  });
  expect(scheduling(before, before)).toEqual({ samples: 0, upperMs: null });
  expect(() => scheduling(before, snapshot(0, 0, 1))).toThrow(/reset/);
  expect(() => scheduling('', before)).toThrow(/histogram/);
});

const run = { id: 'a', status: 'succeeded', created: 0, finished: 1000, step_status: 'succeeded' };
const trigger = { ...run, node_id: 'n0', queued: null, started: 0, done: 0 };
const rows = [
  trigger,
  { ...run, queued: 0, started: 100, done: 500 },
  { ...run, queued: 550, started: 650, done: 1000 },
];

it('reports a bounded backlog without claiming completed run latency', () => {
  expect(summarize(rows, 1, 700, { samples: 1 }, 800)).toMatchObject({
    completed: 0,
    unfinished: 1,
    workerSteps: 1,
    stepsPerSecond: 1.25,
    runLatencyMs: null,
    drainMs: null,
  });
});

it('counts each run once and excludes inline triggers from worker throughput', () => {
  const report = summarize(rows, 1, 700, { samples: 1 });
  expect(report).toMatchObject({
    runs: 1,
    workerSteps: 2,
    peakActiveRuns: 1,
    peakQueuedSteps: 1,
    drainMs: 300,
    stepsPerSecond: 2,
    runLatencyMs: { p95: 1000 },
    queueWaitMs: { p95: 100 },
  });
});

it('rejects partial batches, unrelated worker samples and incomplete steps', () => {
  expect(() => summarize(rows, 2, 700, { samples: 1 })).toThrow(/accepted/);
  expect(() => summarize(rows, 1, 700, { samples: 3 })).toThrow(/sample/);
  expect(() =>
    summarize([...rows, { ...run, step_status: 'queued' }], 1, 700, { samples: 1 }),
  ).toThrow(/Incomplete/);
});
