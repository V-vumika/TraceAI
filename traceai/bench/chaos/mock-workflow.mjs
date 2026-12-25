import assert from 'node:assert/strict';
import { randomBytes, randomUUID } from 'node:crypto';
import { createRequire } from 'node:module';
import { setTimeout as delay } from 'node:timers/promises';

const baseUrl = process.env.TRACEAI_BENCH_API_URL ?? 'http://127.0.0.1:4000';
const withWorkerCrashes = process.argv.includes('--worker-crashes');
const requestConcurrency = withWorkerCrashes ? 2 : 10;
const runCount = withWorkerCrashes ? Number(process.env.TRACEAI_CHAOS_RUNS) : 200;
const deadlineMs = (withWorkerCrashes ? (45 * runCount) / 1_000 : 10) * 60_000;
const pollIntervalMs = withWorkerCrashes ? 10_000 : 1_000;
const models = [
  { id: 'classify', prompt: 'Classify' },
  { id: 'summarize', prompt: 'Summarize' },
];
const gates = Array.from({ length: withWorkerCrashes ? 0 : 6 }, (_, index) => `gate-${index + 1}`);

const graph = {
  nodes: [
    { id: 'start', data: { nodeType: 'manual-trigger' } },
    ...models.map(({ id, prompt }) => ({
      id,
      data: {
        nodeType: 'llm',
        config: { provider: 'mock', prompt: `${prompt} {{ input.ticket }}` },
      },
    })),
    { id: 'merge', data: { nodeType: 'merge', config: { mode: 'all' } } },
    ...gates.map((id) => ({
      id,
      data: { nodeType: 'condition', config: { expression: '{{ trigger.approved }}' } },
    })),
  ].map((node, index) => ({ ...node, position: { x: index * 200, y: 0 } })),
  edges: [
    ...models.flatMap(({ id }) => [
      { id: `start-${id}`, source: 'start', target: id },
      { id: `${id}-merge`, source: id, target: 'merge' },
    ]),
    ...gates.map((target, index) => ({
      id: `to-${target}`,
      source: index === 0 ? 'merge' : gates[index - 1],
      target,
      ...(index > 0 && { sourceHandle: 'true' }),
    })),
  ],
};

async function request(path, { method = 'GET', status = 200, token, body } = {}) {
  const response = await fetch(new URL(path, baseUrl), {
    method,
    headers: {
      ...(token && { authorization: `Bearer ${token}` }),
      ...(body !== undefined && { 'content-type': 'application/json' }),
    },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(withWorkerCrashes ? 60_000 : 20_000),
  });
  assert.equal(response.status, status, `Unexpected response for ${method} ${path}`);
  return response.json();
}

async function inBatches(items, operation) {
  for (let start = 0; start < items.length; start += requestConcurrency) {
    await Promise.all(items.slice(start, start + requestConcurrency).map(operation));
  }
}

async function main(database) {
  const account = {
    email: `mock-workflow-${randomUUID()}@example.com`,
    password: randomBytes(24).toString('base64url'),
  };
  await request('/auth/signup', {
    method: 'POST',
    status: 201,
    body: { ...account, name: 'Mock workflow benchmark' },
  });
  const { accessToken: token } = await request('/auth/login', { method: 'POST', body: account });
  const { workspace } = await request('/workspaces', {
    method: 'POST',
    status: 201,
    token,
    body: { name: 'Mock workflow benchmark' },
  });
  const { workflow } = await request(`/workspaces/${workspace.id}/workflows`, {
    method: 'POST',
    status: 201,
    token,
    body: { name: withWorkerCrashes ? 'Mock workflow crash benchmark' : 'Ten-node mock workflow' },
  });
  await request(`/workflows/${workflow.id}/draft`, {
    method: 'PATCH',
    token,
    body: { graph },
  });
  const workflowPath = `/api/v1/workflows/${workflow.id}`;
  const { versionId } = await request(`${workflowPath}/publish`, {
    method: 'POST',
    status: 201,
    token,
  });
  assert.equal(graph.nodes.length, withWorkerCrashes ? 4 : 10);

  // The crash workload can outlast the user's access token.
  const runToken = withWorkerCrashes
    ? (
        await request(`/api/v1/workspaces/${workspace.id}/api-keys`, {
          method: 'POST',
          status: 201,
          token,
          body: { name: 'Worker crash benchmark' },
        })
      ).key
    : token;
  const pending = new Map();
  const started = performance.now();
  await inBatches(
    Array.from({ length: runCount }, (_, index) => `ticket-${index + 1}`),
    async (ticket) => {
      const { runId } = await request(`${workflowPath}/runs`, {
        method: 'POST',
        status: 202,
        token: runToken,
        body: { versionId, input: { ticket, approved: true } },
      });
      assert.equal(typeof runId, 'string');
      assert.ok(!pending.has(runId), `Duplicate run ID ${runId}`);
      if (pending.size === 0) process.send?.('workload-started');
      pending.set(runId, ticket);
    },
  );
  console.log(`Accepted ${pending.size} runs for workflow ${workflow.id}.`);

  const nodeIds = graph.nodes.map(({ id }) => id).sort();
  let successfulSteps = 0;
  while (pending.size > 0) {
    assert.ok(performance.now() - started < deadlineMs, `${pending.size} runs are still pending`);
    const countBefore = pending.size;
    let ready = [...pending];
    if (database) {
      // Poll one small status query instead of rereading the steps for every unfinished run.
      const finished = await database`select id from public.workflow_runs
        where workflow_id = ${workflow.id} and status in ('succeeded', 'failed', 'cancelled', 'timed_out')`;
      ready = finished.filter(({ id }) => pending.has(id)).map(({ id }) => [id, pending.get(id)]);
    }
    await inBatches(ready, async ([id, ticket]) => {
      const { run, steps } = await request(`/api/v1/runs/${id}`, { token: runToken });
      if (['queued', 'running', 'waiting'].includes(run.status)) return;

      assert.equal(run.status, 'succeeded', `Run ${id} finished with ${run.status}`);
      assert.equal(run.versionId, versionId, `Run ${id} used an unexpected version`);
      assert.deepEqual(
        steps.map(({ nodeId }) => nodeId).sort(),
        nodeIds,
        `Wrong steps for run ${id}`,
      );
      const byNode = new Map(steps.map((step) => [step.nodeId, step]));
      for (const step of steps) {
        assert.equal(step.status, 'succeeded', `Run ${id}, step ${step.nodeId}`);
        assert.equal(step.attempt, 1, `Unexpected retry for run ${id}, step ${step.nodeId}`);
      }
      const expected = Object.fromEntries(
        models.map(({ id, prompt }) => [id, `Mock response: ${prompt} ${ticket}`]),
      );
      for (const { id: nodeId } of models) {
        assert.equal(byNode.get(nodeId).output, expected[nodeId], `Wrong mock reply for run ${id}`);
      }
      assert.deepEqual(
        byNode.get(gates.at(-1) ?? 'merge').output,
        expected,
        `Wrong final output for run ${id}`,
      );
      successfulSteps += steps.length;
      pending.delete(id);
    });
    if (pending.size !== countBefore)
      console.log(`Succeeded ${runCount - pending.size}/${runCount}.`);
    if (pending.size) await delay(pollIntervalMs);
  }
  console.log(
    JSON.stringify(
      {
        workflowId: workflow.id,
        versionId,
        runs: runCount,
        successfulSteps,
        mockOutputs: runCount * models.length,
        elapsedSeconds: Number(((performance.now() - started) / 1_000).toFixed(2)),
      },
      null,
      2,
    ),
  );
}

if (withWorkerCrashes) {
  assert.ok(
    process.send && Number.isSafeInteger(runCount) && runCount >= 1_000,
    'Use pnpm bench:worker-crashes',
  );
  const postgres = createRequire(new URL('../../packages/db/package.json', import.meta.url))(
    'postgres',
  );
  const database = postgres(process.env.DATABASE_URL, { max: 1 });
  try {
    await main(database);
  } finally {
    await database.end();
  }
} else {
  await main();
}
