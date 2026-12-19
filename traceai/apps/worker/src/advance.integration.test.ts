import { randomUUID } from 'node:crypto';
import { createLocalCredentialKeyring, encryptCredential } from '@traceai/crypto';
import { EventEmitter } from 'node:events';
import { request as httpRequest, type ClientRequest, type IncomingMessage, type RequestOptions } from 'node:http';
import { request as httpsRequest } from 'node:https';
import { Readable } from 'node:stream';
import { Queue, QueueEvents, Worker } from 'bullmq';
import { and, eq, inArray, sql } from 'drizzle-orm';
import { afterAll, beforeAll, expect, it, vi } from 'vitest';
import {
  client,
  cancelRemainingSteps,
  credentials,
  db,
  insertRun,
  memberships,
  stepRuns,
  users,
  workflowRuns,
  workflows,
  workflowVersions,
  workspaces,
} from '@traceai/db';
import {
  compileGraph,
  StepDispatcher,
  runCancellationKey,
  stepJobId,
  stepQueueName,
  stepRedisConnection,
  type StepJob,
} from '@traceai/engine';
import { advance, type StepCompletion } from './advance';
import { executeClaimedStep } from './execute-step';
import { workspaceCredentials } from './credentials';
import { createGraphRedis } from './graph-cache';
import { createStepWorker, processStepJob } from './worker';

vi.mock('node:http', { spy: true });
vi.mock('node:https', { spy: true });

const workspaceId = randomUUID();
const workflowId = randomUUID();
const versionId = randomUUID();
const routingVersionId = randomUUID();
const executionVersionId = randomUUID();
const retryVersionId = randomUUID();
const runIds: string[] = [];
const redis = createGraphRedis(process.env);
const definition = {
  nodes: [
    { id: 'trigger', data: { nodeType: 'manual-trigger' } },
    ...['left', 'right', 'child'].map((id) => ({ id, data: { nodeType: 'delay' } })),
  ],
  edges: [
    { id: '1', source: 'trigger', target: 'left' },
    { id: '2', source: 'trigger', target: 'right' },
    { id: '3', source: 'left', target: 'child' },
    { id: '4', source: 'right', target: 'child' },
  ],
};
const graph = compileGraph(definition);
const success: StepCompletion = {
  status: 'success',
  output: { ok: true },
  logs: [],
  durationMs: 10,
};
const failure: StepCompletion = {
  status: 'error',
  error: { code: 'internal', message: 'step failed', retryable: false },
  logs: [],
  durationMs: 10,
};

function job(runId: string, nodeId: string): StepJob {
  return { runId, nodeId, iteration: 0, attempt: 1 };
}

async function seedRun(left: string, right: string, status = 'running') {
  const runId = randomUUID();
  await db.transaction(async (tx) => {
    await tx
      .insert(workflowRuns)
      .values({ id: runId, workflowId, workflowVersionId: versionId, status });
    await tx.insert(stepRuns).values([
      { runId, nodeId: 'left', status: left },
      { runId, nodeId: 'right', status: right },
      { runId, nodeId: 'child', status: 'pending' },
      { runId, nodeId: 'child', status: 'pending', iteration: 1 },
    ]);
  });
  runIds.push(runId);
  return runId;
}

async function readSteps(runId: string) {
  return db.select().from(stepRuns).where(eq(stepRuns.runId, runId));
}

async function seedRetryRun() {
  const runId = randomUUID();
  await db.transaction(async (tx) => {
    await tx.insert(workflowRuns).values({
      id: runId,
      workflowId,
      workflowVersionId: retryVersionId,
      status: 'queued',
      input: {},
    });
    await tx.insert(stepRuns).values([
      { runId, nodeId: 'start', status: 'succeeded', output: {} },
      { runId, nodeId: 'chat', status: 'queued' },
    ]);
  });
  runIds.push(runId);
  return runId;
}

beforeAll(async () => {
  await db.transaction(async (tx) => {
    await tx.insert(workspaces).values({ id: workspaceId, name: 'Advance test' });
    await tx
      .insert(workflows)
      .values({ id: workflowId, workspaceId, name: 'Advance test', definition });
    await tx.insert(workflowVersions).values({ id: versionId, workflowId, version: 1, definition });
    await tx.insert(workflowVersions).values({
      id: retryVersionId,
      workflowId,
      version: 4,
      definition: {
        nodes: [
          { id: 'start', data: { nodeType: 'manual-trigger' } },
          {
            id: 'chat',
            data: {
              nodeType: 'llm',
              config: { provider: 'openai', model: 'example', prompt: 'Hello' },
              settings: { maxRetries: 1, timeoutSeconds: 1 },
            },
          },
        ],
        edges: [{ id: 'start-chat', source: 'start', target: 'chat' }],
      },
    });
  });
}, 60000);

it('executes a published workflow and persists inputs, the selected branch, and final output', async () => {
  const trigger = { approved: true, number: 4 };
  const executable = {
    nodes: [
      { id: 'start', data: { nodeType: 'manual-trigger' } },
      {
        id: 'condition',
        data: { nodeType: 'condition', config: { expression: '{{ input.approved }}' } },
      },
      {
        id: 'compute',
        data: { nodeType: 'javascript', config: { code: 'return { answer: input.number * 2 };' } },
      },
      { id: 'unused', data: { nodeType: 'javascript', config: { code: 'throw new Error();' } } },
      { id: 'llm', data: { nodeType: 'llm', config: { prompt: 'Answer {{ input.answer }}' } } },
      { id: 'merge', data: { nodeType: 'merge', config: { mode: 'all' } } },
    ],
    edges: [
      { id: 'start-condition', source: 'start', target: 'condition' },
      { id: 'true', source: 'condition', sourceHandle: 'true', target: 'compute' },
      { id: 'false', source: 'condition', sourceHandle: 'false', target: 'unused' },
      { id: 'compute-llm', source: 'compute', target: 'llm' },
      { id: 'llm-merge', source: 'llm', target: 'merge' },
      { id: 'unused-merge', source: 'unused', target: 'merge' },
    ],
  };
  const runId = randomUUID();
  await db.transaction(async (tx) => {
    await tx
      .insert(workflowVersions)
      .values({ id: executionVersionId, workflowId, version: 3, definition: executable });
    await tx.insert(workflowRuns).values({
      id: runId,
      workflowId,
      workflowVersionId: executionVersionId,
      status: 'queued',
      input: trigger,
    });
    await tx.insert(stepRuns).values(
      executable.nodes.map(({ id: nodeId }) => ({
        runId,
        nodeId,
        status: nodeId === 'start' ? 'succeeded' : nodeId === 'condition' ? 'queued' : 'pending',
        output: nodeId === 'start' ? trigger : undefined,
        finishedAt: nodeId === 'start' ? new Date() : undefined,
      })),
    );
  });
  runIds.push(runId);

  const dispatcher = { enqueue: vi.fn().mockResolvedValue(undefined) };
  for (const nodeId of ['condition', 'compute', 'llm', 'merge']) {
    await processStepJob(job(runId, nodeId), redis, executeClaimedStep, dispatcher);
  }
  expect(dispatcher.enqueue.mock.calls).toEqual([
    [[job(runId, 'compute')]],
    [[job(runId, 'llm')]],
    [[job(runId, 'merge')]],
  ]);
  expect(await readSteps(runId)).toEqual(
    expect.arrayContaining([
      expect.objectContaining({
        nodeId: 'condition',
        status: 'succeeded',
        input: trigger,
        branch: 'true',
      }),
      expect.objectContaining({ nodeId: 'unused', status: 'skipped' }),
      expect.objectContaining({
        nodeId: 'llm',
        input: { answer: 8 },
        inputCaptured: true,
        output: 'Mock response: Answer 8',
      }),
      expect.objectContaining({
        nodeId: 'merge',
        status: 'succeeded',
        output: { llm: 'Mock response: Answer 8' },
      }),
    ]),
  );
  expect(
    await db.query.workflowRuns.findFirst({ where: eq(workflowRuns.id, runId) }),
  ).toMatchObject({ status: 'succeeded' });
}, 60000);

it.each([
  { version: 5, input: { example: 'saved' }, expression: 'input.example', text: 'saved' },
  { version: 6, input: null, expression: 'input', text: 'null' },
])('executes a safe replay with saved input $text and no downstream steps', async ({ version, input, expression, text }) => {
  const originalId = randomUUID();
  const replayVersionId = randomUUID();
  const sourceStepId = randomUUID();
  const trigger = { name: 'original' };
  const iteration = 2;
  const replay = await db.transaction(async (tx) => {
    await tx.insert(workflowVersions).values({
      id: replayVersionId,
      workflowId,
      version,
      definition: {
        nodes: [
          { id: 'start', data: { nodeType: 'manual-trigger' } },
          {
            id: 'chat',
            data: { nodeType: 'llm', config: { provider: 'openai', model: 'example', prompt: 'Old prompt' } },
          },
          { id: 'later', data: { nodeType: 'delay' } },
        ],
        edges: [
          { id: 'start-chat', source: 'start', target: 'chat' },
          { id: 'chat-later', source: 'chat', target: 'later' },
        ],
      },
    });
    await tx.insert(workflowRuns).values({
      id: originalId, workflowId, workflowVersionId: replayVersionId, status: 'failed', input: trigger,
    });
    await tx.insert(stepRuns).values([
      { runId: originalId, nodeId: 'start', iteration, status: 'succeeded', output: { example: 'parent' } },
      { id: sourceStepId, runId: originalId, nodeId: 'chat', iteration, status: 'failed', input, inputCaptured: true },
    ]);
    return insertRun(tx, {
      workflowId,
      versionId: replayVersionId,
      input: trigger,
      replay: {
        sourceStepId,
        contextRunId: originalId,
        contextIteration: iteration,
        configOverrides: { prompt: `{{ ${expression} }} {{ trigger.name }} {{ nodes.start.output.example }}` },
        safeMode: true,
      },
      steps: [{ nodeId: 'chat', status: 'queued', input }],
    });
  });
  runIds.push(originalId, replay.runId);

  const enqueue = vi.fn().mockResolvedValue(undefined);
  await processStepJob(job(replay.runId, 'chat'), redis, executeClaimedStep, { enqueue });

  expect(await readSteps(replay.runId)).toMatchObject([
    { nodeId: 'chat', status: 'succeeded', input, inputCaptured: true, output: `Mock response: ${text} original parent` },
  ]);
  expect(await db.query.workflowRuns.findFirst({ where: eq(workflowRuns.id, replay.runId) }))
    .toMatchObject({ status: 'succeeded' });
  expect(enqueue).not.toHaveBeenCalled();
}, 60000);

it('resumes from a saved step, follows the new branch and reuses a join input safely', async () => {
  const { persistStepReplay } = await import('../../api/src/runs');
  const userId = randomUUID();
  const originalId = randomUUID();
  const replayVersionId = randomUUID();
  const input = { replay: true };
  const sideOutput = { team: 'support' };
  const versionDefinition = {
    nodes: [
      { id: 'start', data: { nodeType: 'manual-trigger' } },
      { id: 'choose', data: { nodeType: 'condition', config: { expression: 'false' } } },
      { id: 'send', data: { nodeType: 'http', config: { method: 'POST', url: 'https://example.test/submit' } } },
      { id: 'old', data: { nodeType: 'javascript', config: { code: 'return "old branch";' } } },
      { id: 'side', data: { nodeType: 'javascript', config: { code: 'return "unused source code";' } } },
      { id: 'join', data: { nodeType: 'merge', config: { mode: 'all' } } },
      { id: 'unrelated', data: { nodeType: 'delay' } },
    ],
    edges: [
      { id: '1', source: 'start', target: 'choose' },
      { id: '2', source: 'start', target: 'side' },
      { id: '3', source: 'choose', target: 'send', sourceHandle: 'true' },
      { id: '4', source: 'choose', target: 'old', sourceHandle: 'false' },
      { id: '5', source: 'send', target: 'join' },
      { id: '6', source: 'old', target: 'join' },
      { id: '7', source: 'side', target: 'join' },
      { id: '8', source: 'start', target: 'unrelated' },
    ],
  };
  const http = vi.mocked(httpsRequest).mockImplementation(() => {
    throw new Error('A downstream replay made a live HTTP request.');
  });
  try {
    await db.transaction(async (tx) => {
      await tx.insert(users).values({ id: userId, email: `${userId}@example.test`, name: 'Replay test', passwordHash: 'unused' });
      await tx.insert(memberships).values({ workspaceId, userId, role: 'owner' });
      await tx.insert(workflowVersions).values({ id: replayVersionId, workflowId, version: 8, definition: versionDefinition });
      await tx.insert(workflowRuns).values({
        id: originalId, workflowId, workflowVersionId: replayVersionId, status: 'succeeded', input: { replay: false },
      });
      await tx.insert(stepRuns).values([
        { runId: originalId, nodeId: 'start', status: 'succeeded', output: { replay: false } },
        { runId: originalId, nodeId: 'choose', status: 'succeeded', branch: 'false', input, inputCaptured: true },
        { runId: originalId, nodeId: 'side', status: 'succeeded', output: sideOutput },
        { runId: originalId, nodeId: 'send', status: 'skipped' },
        { runId: originalId, nodeId: 'old', status: 'succeeded', output: 'old branch' },
      ]);
    });
    runIds.push(originalId);
    const replay = await persistStepReplay({ runId: originalId, nodeId: 'choose' }, userId, {
      safeMode: true, configOverrides: { expression: 'input.replay' },
    }, async () => undefined);
    if (replay.status !== 'queued') throw new Error(`Expected a queued replay, got ${replay.status}.`);
    const { runId, readySteps } = replay.run;
    runIds.push(runId);
    expect(readySteps).toEqual([job(runId, 'choose')]);

    const enqueue = vi.fn().mockResolvedValue(undefined);
    for (const nodeId of ['choose', 'send', 'join']) {
      await processStepJob(job(runId, nodeId), redis, executeClaimedStep, { enqueue });
    }
    const fixture = { status: 200, headers: {}, body: null };
    expect(enqueue.mock.calls).toEqual([[[job(runId, 'send')]], [[job(runId, 'join')]]]);
    expect(http).not.toHaveBeenCalled();
    const steps = await readSteps(runId);
    expect(steps).not.toContainEqual(expect.objectContaining({ nodeId: 'unrelated' }));
    expect(steps).toEqual(expect.arrayContaining([
      expect.objectContaining({ nodeId: 'choose', status: 'succeeded', input, branch: 'true' }),
      expect.objectContaining({ nodeId: 'send', status: 'succeeded', input, output: fixture }),
      expect.objectContaining({ nodeId: 'old', status: 'skipped' }),
      expect.objectContaining({ nodeId: 'side', status: 'succeeded', output: sideOutput, leaseId: null }),
      expect.objectContaining({ nodeId: 'join', status: 'succeeded', output: { send: fixture, side: sideOutput } }),
    ]));
    expect(await db.query.workflowRuns.findFirst({ where: eq(workflowRuns.id, runId) })).toMatchObject({ status: 'succeeded' });
  } finally {
    http.mockRestore();
    await db.delete(memberships).where(eq(memberships.userId, userId));
    await db.delete(users).where(eq(users.id, userId));
    await redis.del(`graph:${replayVersionId}`).catch(() => undefined);
  }
}, 60000);

it('sends no HTTP or email-provider POST during safe replay', async () => {
  vi.stubEnv('NODE_ENV', 'test');
  vi.stubEnv('JWT_ACCESS_SECRET', 'local-replay-test-access-signing-secret');
  vi.stubEnv('JWT_REFRESH_SECRET', 'local-replay-test-refresh-signing-secret');
  const { app } = await import('../../api/src/server');
  const userId = randomUUID();
  const email = `replay-${userId}@example.test`;
  const httpVersion = randomUUID();
  const nodeId = 'send';
  const mail = {
    id: randomUUID(),
    runId: randomUUID(),
    input: {
      url: 'https://mail.example.test/send',
      body: { to: 'recipient@example.test', subject: 'Replay test' },
    },
  };
  const sources = [
    {
      id: randomUUID(),
      runId: randomUUID(),
      input: { url: 'http://hooks.example.test/events', body: { event: 'sample' } },
    },
    mail,
  ];
  const plainHttp = vi.mocked(httpRequest).mockImplementation(() => {
    throw new Error('Unexpected outbound HTTP request in the safe replay test.');
  });
  const sentBodies: unknown[] = [];
  const https = vi.mocked(httpsRequest).mockImplementation(((
    _url: URL,
    _options: RequestOptions,
    respond: (message: IncomingMessage) => void,
  ) => {
    const request = new EventEmitter() as ClientRequest;
    request.end = ((body: string) => {
      sentBodies.push(JSON.parse(body));
      respond(Object.assign(Readable.from(['{"accepted":true}']), {
        statusCode: 202,
        headers: { 'content-type': 'application/json' },
      }) as unknown as IncomingMessage);
      return request;
    }) as ClientRequest['end'];
    return request;
  }) as typeof httpsRequest);
  const enqueue = vi.spyOn(StepDispatcher.prototype, 'enqueue').mockResolvedValue(undefined);

  try {
    await app.ready();
    await db.transaction(async (tx) => {
      await tx.insert(users).values({ id: userId, email, name: 'Replay test', passwordHash: 'unused' });
      await tx.insert(memberships).values({ workspaceId, userId, role: 'owner' });
      await tx.insert(workflowVersions).values({
        id: httpVersion,
        workflowId,
        version: 7,
        definition: {
          nodes: [
            { id: 'start', data: { nodeType: 'manual-trigger' } },
            {
              id: nodeId,
              data: {
                nodeType: 'http',
                config: {
                  method: 'POST',
                  url: '{{ input.url }}',
                  headers: '{"content-type":"application/json"}',
                  body: '{{ input.body }}',
                },
              },
            },
          ],
          edges: [{ id: 'start-send', source: 'start', target: nodeId }],
        },
      });
      await tx.insert(workflowRuns).values(sources.map(({ runId }) => ({
        id: runId, workflowId, workflowVersionId: httpVersion, status: 'failed',
      })));
      await tx.insert(stepRuns).values(sources.map((source) => ({
        ...source, nodeId, status: 'failed', inputCaptured: true,
      })));
    });
    runIds.push(...sources.map(({ runId }) => runId));

    const headers = { authorization: `Bearer ${app.jwt.sign({ sub: userId, email })}` };
    async function runReplay(stepId: string, output: unknown, safeMode?: boolean) {
      enqueue.mockClear();
      const response = await app.inject({
        method: 'POST',
        url: `/api/v1/steps/${stepId}/replay`,
        headers,
        payload: safeMode === undefined ? undefined : { safeMode },
      });
      expect(response.statusCode).toBe(202);
      const { runId } = response.json<{ runId: string }>();
      runIds.push(runId);
      expect(enqueue).toHaveBeenCalledExactlyOnceWith([job(runId, nodeId)]);
      const dispatch = enqueue.mock.calls[0]?.[0][0];
      if (!dispatch) throw new Error('Expected a queued replay step.');
      await processStepJob(dispatch, redis, executeClaimedStep, { enqueue: vi.fn() });
      const snapshot = await app.inject({ method: 'GET', url: `/api/v1/runs/${runId}`, headers });
      expect(snapshot.statusCode).toBe(200);
      expect(snapshot.json()).toMatchObject({
        run: { status: 'succeeded', mode: 'replay' },
        steps: [{ nodeId, status: 'succeeded', output }],
      });
    }

    for (const source of sources) {
      await runReplay(source.id, { status: 200, headers: {}, body: null });
      expect(plainHttp).not.toHaveBeenCalled();
      expect(https).not.toHaveBeenCalled();
    }

    await runReplay(mail.id, {
      status: 202,
      headers: { 'content-type': 'application/json' },
      body: { accepted: true },
    }, false);
    expect(https).toHaveBeenCalledExactlyOnceWith(
      new URL(mail.input.url),
      expect.objectContaining({ method: 'POST' }),
      expect.any(Function),
    );
    expect(sentBodies).toEqual([mail.input.body]);
  } finally {
    plainHttp.mockRestore();
    https.mockRestore();
    enqueue.mockRestore();
    vi.unstubAllEnvs();
    await app.close();
    await db.delete(memberships).where(eq(memberships.userId, userId));
    await db.delete(users).where(eq(users.id, userId));
    await redis.del(`graph:${httpVersion}`).catch(() => undefined);
  }
}, 60000);

afterAll(async () => {
  try {
    await db.transaction(async (tx) => {
      await tx.delete(stepRuns).where(inArray(stepRuns.runId, runIds));
      await tx.delete(workflowRuns).where(inArray(workflowRuns.id, runIds));
      await tx.delete(workflowVersions).where(eq(workflowVersions.workflowId, workflowId));
      await tx.delete(workflows).where(eq(workflows.id, workflowId));
      await tx.delete(workspaces).where(eq(workspaces.id, workspaceId));
    });
    await redis
      .del(
        `graph:${versionId}`,
        `graph:${routingVersionId}`,
        `graph:${executionVersionId}`,
        `graph:${retryVersionId}`,
      )
      .catch(() => undefined);
  } finally {
    redis.disconnect();
    await client.end();
  }
}, 60000);

it.each(['succeeded', 'failed'] as const)(
  'executes the delayed retry once and leaves the step %s',
  async (expectedStatus) => {
    const runId = await seedRetryRun();

    const options = {
      prefix: `retry-test-${randomUUID()}`,
      connection: {
        ...stepRedisConnection(process.env),
        maxRetriesPerRequest: null,
        connectTimeout: 3000,
        retryStrategy: () => null,
      },
    };
    const dispatcher = new StepDispatcher(options);
    const queue = new Queue<StepJob>(stepQueueName, options);
    const events = new QueueEvents(stepQueueName, options);
    const first = job(runId, 'chat');
    const next = { ...first, attempt: 2 };
    const fetch = vi
      .spyOn(globalThis, 'fetch')
      .mockRejectedValue(new Error('Unexpected provider request'))
      .mockResolvedValueOnce(new Response(null, { status: 429, headers: { 'Retry-After': '5' } }))
      .mockResolvedValueOnce(
        expectedStatus === 'succeeded'
          ? Response.json({ choices: [{ message: { role: 'assistant', content: 'Done' } }] })
          : new Response(null, { status: 503 }),
      );
    const execute = vi.fn(
      async (...[step, data, graph, signal]: Parameters<typeof executeClaimedStep>) => {
        if (data.attempt === 2) {
          expect(step.logs).toBeNull();
          // A completion from the previous attempt must not overwrite a newer running attempt.
          expect(
            await db.transaction((tx) =>
              advance(
                tx,
                first,
                graph,
                { ...success, logs: ['Stale attempt'] },
                step.leaseId ?? undefined,
              ),
            ),
          ).toEqual([]);
          expect((await readSteps(runId)).find(({ nodeId }) => nodeId === 'chat')?.logs).toBeNull();
        }
        const result = await executeClaimedStep(step, data, graph, signal, 'example-key');
        return result && { ...result, logs: [`Attempt ${data.attempt}`] };
      },
    );
    const worker = createStepWorker({ ...options, autorun: false }, redis, execute, dispatcher);

    try {
      await events.waitUntilReady();
      const started = Date.now();
      await processStepJob(first, redis, execute, dispatcher);
      const step = (await readSteps(runId)).find(({ nodeId }) => nodeId === 'chat');
      expect(step).toMatchObject({
        status: 'retrying',
        attempt: 2,
        finishedAt: null,
        leaseId: null,
        leaseExpiresAt: null,
        logs: ['Attempt 1'],
        error: { code: 'provider-error', retryable: true, details: { status: 429 } },
      });
      expect(step?.retryAt?.getTime()).toBeGreaterThanOrEqual(started + 5000);
      expect(
        await db.query.workflowRuns.findFirst({ where: eq(workflowRuns.id, runId) }),
      ).toMatchObject({ status: 'running' });

      const queued = await queue.getJob(stepJobId(next));
      if (!queued || !step?.retryAt) throw new Error('Expected a saved and queued retry');
      expect(queued.data).toEqual(next);
      expect(queued.timestamp + queued.delay).toBe(step.retryAt.getTime());
      expect(await queued.getState()).toBe('delayed');
      await processStepJob(first, redis, execute, dispatcher);
      expect(execute).toHaveBeenCalledTimes(1);

      const running = worker.run();
      try {
        await queued.waitUntilFinished(events, 30000);
        expect((await queue.getJob(stepJobId(next)))?.processedOn).toBeGreaterThanOrEqual(
          step.retryAt.getTime(),
        );
      } finally {
        await worker.close();
        await running;
      }

      expect(execute.mock.calls.map(([, data]) => data.attempt)).toEqual([1, 2]);
      expect(fetch).toHaveBeenCalledTimes(2);
      expect(await queue.getJob(stepJobId({ ...next, attempt: 3 }))).toBeUndefined();
      expect((await readSteps(runId)).find(({ nodeId }) => nodeId === 'chat')).toMatchObject({
        status: expectedStatus,
        attempt: 2,
        retryAt: null,
        logs: ['Attempt 2'],
        finishedAt: expect.any(Date),
        ...(expectedStatus === 'succeeded'
          ? { output: 'Done', error: null }
          : { error: { code: 'provider-error', details: { status: 503 } } }),
      });
      expect(
        await db.query.workflowRuns.findFirst({ where: eq(workflowRuns.id, runId) }),
      ).toMatchObject({ status: expectedStatus });
    } finally {
      fetch.mockRestore();
      await worker.close();
      await events.close();
      await dispatcher.close();
      await queue.obliterate({ force: true });
      await queue.close();
    }
  },
  60000,
);

it.each([
  { version: 20, idempotencyKey: undefined },
  { version: 21, idempotencyKey: 'order-{{ input.orderId }}' },
])(
  'reuses the HTTP idempotency key after a persisted retry (version $version)',
  async ({ version, idempotencyKey }) => {
    const httpVersion = randomUUID();
    const runId = randomUUID();
    const input = { orderId: 'A17' };
    const work = job(runId, 'submit:order');
    const versionDefinition = {
      nodes: [
        { id: 'start', data: { nodeType: 'manual-trigger' } },
        {
          id: work.nodeId,
          data: {
            nodeType: 'http',
            config: { method: 'POST', url: 'https://example.com/orders', idempotencyKey },
            settings: { maxRetries: 1 },
          },
        },
      ],
      edges: [{ id: 'start-order', source: 'start', target: work.nodeId }],
    };
    await db.transaction(async (tx) => {
      await tx
        .insert(workflowVersions)
        .values({ id: httpVersion, workflowId, version, definition: versionDefinition });
      await tx.insert(workflowRuns).values({
        id: runId,
        workflowId,
        workflowVersionId: httpVersion,
        status: 'queued',
        input,
      });
      await tx.insert(stepRuns).values([
        { runId, nodeId: 'start', status: 'succeeded', output: input },
        { runId, nodeId: work.nodeId, status: 'queued' },
      ]);
    });
    runIds.push(runId);

    const seenKeys: unknown[] = [];
    const http = vi.mocked(httpsRequest).mockImplementation(((
      _url: URL,
      options: RequestOptions,
      respond: (message: IncomingMessage) => void,
    ) => {
      const request = new EventEmitter() as ClientRequest;
      request.end = (() => {
        seenKeys.push((options.headers as Record<string, string>)['idempotency-key']);
        respond(
          Object.assign(Readable.from(['{}']), {
            statusCode: seenKeys.length === 1 ? 503 : 200,
            headers: { 'content-type': 'application/json' },
          }) as unknown as IncomingMessage,
        );
        return request;
      }) as ClientRequest['end'];
      return request;
    }) as typeof httpsRequest);
    const enqueue = vi.fn();
    try {
      await processStepJob(work, redis, executeClaimedStep, { enqueue });
      const next = { ...work, attempt: 2 };
      expect(enqueue).toHaveBeenCalledExactlyOnceWith([{ ...next, retryAt: expect.any(Date) }]);
      const step = (await readSteps(runId)).find(({ nodeId }) => nodeId === work.nodeId);
      expect(step).toMatchObject({ status: 'retrying', attempt: 2, leaseId: null });
      await db
        .update(stepRuns)
        .set({ retryAt: new Date(0) })
        .where(and(eq(stepRuns.runId, runId), eq(stepRuns.nodeId, work.nodeId)));
      await processStepJob(next, redis, executeClaimedStep, { enqueue });
      const expected = idempotencyKey ? 'order-A17' : `${runId}:submit%3Aorder:0`;
      expect(seenKeys).toEqual([expected, expected]);
      expect(await readSteps(runId)).toContainEqual(
        expect.objectContaining({
          nodeId: work.nodeId,
          status: 'succeeded',
          attempt: 2,
        }),
      );
    } finally {
      http.mockRestore();
      await redis.del(`graph:${httpVersion}`).catch(() => undefined);
    }
  },
  30000,
);

it.each([
  { version: 30, otherWorkspace: false, type: 'openai', hasKey: true, succeeds: true },
  { version: 31, otherWorkspace: true, type: 'openai', hasKey: true, succeeds: false },
  { version: 32, otherWorkspace: false, type: 'http_bearer', hasKey: true, succeeds: false },
  { version: 33, otherWorkspace: false, type: 'openai', hasKey: false, succeeds: false },
])(
  'uses a stored credential only when available to the claimed step (version $version)',
  async ({ version, otherWorkspace, type, hasKey, succeeds }) => {
    const keyring = createLocalCredentialKeyring(1, new Map([[1, Buffer.alloc(32, 93)]]));
    const owner = randomUUID();
    const credentialId = randomUUID();
    const credentialWorkspace = otherWorkspace ? randomUUID() : workspaceId;
    const versionId = randomUUID();
    const runId = randomUUID();
    const token = 'test-vault-credential';
    const envelope = await encryptCredential(
      Buffer.from(token),
      { workspaceId: credentialWorkspace, credentialId },
      keyring,
    );
    const definition = {
      nodes: [
        { id: 'start', data: { nodeType: 'manual-trigger' } },
        {
          id: 'chat',
          data: { nodeType: 'llm', config: { provider: 'openai', prompt: 'Hello', credentialId } },
        },
      ],
      edges: [{ id: 'start-chat', source: 'start', target: 'chat' }],
    };
    await db.transaction(async (tx) => {
      if (otherWorkspace)
        await tx
          .insert(workspaces)
          .values({ id: credentialWorkspace, name: 'Other credential workspace' });
      await tx.insert(users).values({
        id: owner,
        name: 'Credential fixture',
        email: `${owner}@example.test`,
        passwordHash: 'DISABLED_DEMO_ACCOUNT',
      });
      await tx.insert(credentials).values({
        id: credentialId,
        workspaceId: credentialWorkspace,
        name: 'Stored credential',
        type,
        createdBy: owner,
        ...envelope,
      });
      await tx.insert(workflowVersions).values({ id: versionId, workflowId, version, definition });
      await tx.insert(workflowRuns).values({
        id: runId,
        workflowId,
        workflowVersionId: versionId,
        status: 'queued',
        input: {},
      });
      await tx.insert(stepRuns).values([
        { runId, nodeId: 'start', status: 'succeeded', output: {} },
        { runId, nodeId: 'chat', status: 'queued' },
      ]);
    });
    runIds.push(runId);
    const fetch = vi.spyOn(globalThis, 'fetch').mockResolvedValue(
      Response.json({
        choices: [{ message: { role: 'assistant', content: 'Safe reply' }, finish_reason: 'stop' }],
      }),
    );
    try {
      await processStepJob(
        job(runId, 'chat'),
        redis,
        (step, work, graph, signal) =>
          executeClaimedStep(
            step,
            work,
            graph,
            signal,
            'fallback-key',
            hasKey ? keyring : undefined,
          ),
        { enqueue: vi.fn() },
      );
      const step = (await readSteps(runId)).find(({ nodeId }) => nodeId === 'chat');
      if (succeeds) {
        expect(fetch).toHaveBeenCalledExactlyOnceWith(
          expect.any(String),
          expect.objectContaining({
            headers: expect.objectContaining({ Authorization: `Bearer ${token}` }),
            body: expect.not.stringContaining(token),
          }),
        );
        expect(step).toMatchObject({ status: 'succeeded', output: 'Safe reply' });
        let borrowed: Buffer | undefined;
        await expect(
          workspaceCredentials(workspaceId, keyring)(
            credentialId,
            'openai',
            new AbortController().signal,
            async (plaintext) => {
              borrowed = plaintext;
              throw new Error('Callback failed');
            },
          ),
        ).rejects.toThrow('Callback failed');
        expect(borrowed).toEqual(Buffer.alloc(token.length));
      } else {
        expect(fetch).not.toHaveBeenCalled();
        expect(step).toMatchObject({
          status: 'failed',
          error: { code: 'invalid-config', retryable: false },
          output: null,
        });
      }
      expect(JSON.stringify(step)).not.toContain(token);
    } finally {
      fetch.mockRestore();
      await db.transaction(async (tx) => {
        await tx.delete(credentials).where(eq(credentials.id, credentialId));
        await tx.delete(users).where(eq(users.id, owner));
        if (otherWorkspace)
          await tx.delete(workspaces).where(eq(workspaces.id, credentialWorkspace));
      });
      await redis.del(`graph:${versionId}`).catch(() => undefined);
    }
  },
  30_000,
);

it('persists a timed-out node attempt and dispatches its retry', async () => {
  const runId = await seedRetryRun();
  const first = job(runId, 'chat');
  const dispatcher = { enqueue: vi.fn().mockResolvedValue(undefined) };
  const abort = vi.fn();
  const fetch = vi.spyOn(globalThis, 'fetch').mockImplementation((_url, options) => {
    const signal = options?.signal;
    if (!signal) throw new Error('Expected an execution signal');
    return new Promise<Response>((_resolve, reject) => {
      signal.addEventListener(
        'abort',
        () => {
          abort(signal.reason);
          reject(signal.reason);
        },
        { once: true },
      );
    });
  });
  try {
    await processStepJob(
      first,
      redis,
      (step, data, graph, signal) => executeClaimedStep(step, data, graph, signal, 'example-key'),
      dispatcher,
    );
    expect(abort).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ name: 'TimeoutError' }),
    );
    const step = (await readSteps(runId)).find(({ nodeId }) => nodeId === 'chat');
    expect(step).toMatchObject({
      status: 'retrying',
      attempt: 2,
      retryAt: expect.any(Date),
      output: null,
      error: { code: 'timeout', retryable: true, nodeId: 'chat' },
    });
    expect(dispatcher.enqueue).toHaveBeenCalledExactlyOnceWith([
      { ...first, attempt: 2, retryAt: step?.retryAt },
    ]);
  } finally {
    fetch.mockRestore();
  }
}, 30000);

it.each(['queued', 'retrying', 'waiting'])(
  'closes an overdue run before executing its %s job',
  async (status) => {
    const runId = await seedRun(status, 'succeeded', status === 'retrying' ? 'running' : status);
    const past = new Date(Date.now() - 60_000);
    await db
      .update(workflowRuns)
      .set({ createdAt: past, maxDurationMs: 100 })
      .where(eq(workflowRuns.id, runId));
    const work = {
      ...job(runId, 'left'),
      attempt: status === 'retrying' ? 2 : 1,
      ...(status === 'waiting' && { resume: true as const }),
    };
    await db
      .update(stepRuns)
      .set({ attempt: work.attempt, retryAt: past, resumeAt: past })
      .where(and(eq(stepRuns.runId, runId), eq(stepRuns.nodeId, work.nodeId)));
    const handler = vi.fn(() => success);
    const enqueue = vi.fn();

    await processStepJob(work, redis, handler, { enqueue });

    expect(handler).not.toHaveBeenCalled();
    expect(enqueue).not.toHaveBeenCalled();
    expect(
      await db.query.workflowRuns.findFirst({ where: eq(workflowRuns.id, runId) }),
    ).toMatchObject({ status: 'timed_out', finishedAt: expect.any(Date) });
    expect(await readSteps(runId)).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ nodeId: 'right', status: 'succeeded' }),
        expect.objectContaining({
          nodeId: work.nodeId,
          status: 'cancelled',
          retryAt: null,
          resumeAt: null,
          startedAt: null,
        }),
        expect.objectContaining({ nodeId: 'child', status: 'cancelled' }),
      ]),
    );
  },
  30000,
);

it('aborts an in-flight step at the run deadline and discards its late success', async () => {
  const runId = await seedRun('queued', 'queued', 'queued');
  const budget = 3000;
  const [run] = await db
    .update(workflowRuns)
    .set({ maxDurationMs: budget, createdAt: sql`clock_timestamp() AT TIME ZONE 'UTC'` })
    .where(eq(workflowRuns.id, runId))
    .returning();
  if (!run) throw new Error('Expected a test run.');
  const aborted = vi.fn();
  const enqueue = vi.fn();

  await processStepJob(
    job(runId, 'left'),
    redis,
    (_step, _job, _graph, signal) =>
      new Promise<StepCompletion>((resolve) => {
        signal.addEventListener(
          'abort',
          () => {
            aborted(signal.reason);
            resolve(success);
          },
          { once: true },
        );
      }),
    { enqueue },
  );

  expect(aborted).toHaveBeenCalledExactlyOnceWith(
    expect.objectContaining({ name: 'TimeoutError' }),
  );
  const saved = await db.query.workflowRuns.findFirst({ where: eq(workflowRuns.id, runId) });
  expect(saved?.status).toBe('timed_out');
  expect(saved?.finishedAt?.getTime()).toBeGreaterThanOrEqual(run.createdAt.getTime() + budget);
  expect(await readSteps(runId)).toEqual(
    expect.arrayContaining([
      expect.objectContaining({
        nodeId: 'left',
        status: 'cancelled',
        leaseId: null,
        leaseExpiresAt: null,
        output: null,
      }),
      expect.objectContaining({ nodeId: 'right', status: 'cancelled' }),
      expect.objectContaining({ nodeId: 'child', status: 'cancelled' }),
    ]),
  );
  expect(enqueue).not.toHaveBeenCalled();
}, 30000);

it('closes an overdue run when a retryable result reaches advance before the scheduler', async () => {
  const runId = await seedRun('running', 'succeeded');
  await db
    .update(workflowRuns)
    .set({ maxDurationMs: 100, createdAt: new Date(Date.now() - 60_000) })
    .where(eq(workflowRuns.id, runId));
  const result: StepCompletion = {
    status: 'error',
    error: { code: 'timeout', message: 'Node timed out.', retryable: true },
    maxRetries: 2,
    logs: [],
    durationMs: 100,
  };

  expect(await db.transaction((tx) => advance(tx, job(runId, 'left'), graph, result))).toEqual([]);
  expect(
    await db.query.workflowRuns.findFirst({ where: eq(workflowRuns.id, runId) }),
  ).toMatchObject({ status: 'timed_out' });
  expect(await readSteps(runId)).toContainEqual(
    expect.objectContaining({
      nodeId: 'left',
      attempt: 1,
      status: 'cancelled',
      retryAt: null,
    }),
  );
}, 30000);

it('aborts an in-flight step on the Redis flag and saves it as cancelled without retrying', async () => {
  const runId = await seedRun('queued', 'queued');
  const dispatcher = new StepDispatcher({ connection: stepRedisConnection(process.env) });
  const enqueue = vi.fn();
  const error = {
    code: 'cancelled',
    message: 'Execution was cancelled.',
    retryable: false,
  } as const;
  let finish: (() => void) | undefined;
  const onAbort = vi.fn();
  const handler = vi.fn(
    (...[, , , signal]: Parameters<typeof executeClaimedStep>) =>
      new Promise<StepCompletion>((resolve) => {
        finish = () => resolve({ status: 'error', error, logs: [], durationMs: 0 });
        signal.addEventListener(
          'abort',
          () => {
            onAbort(signal.reason);
            finish?.();
          },
          { once: true },
        );
      }),
  );
  const processing = processStepJob(job(runId, 'left'), redis, handler, { enqueue });
  try {
    await vi.waitFor(() => expect(handler).toHaveBeenCalledOnce(), { timeout: 5000 });
    await db.transaction(async (tx) => {
      await tx.update(workflowRuns).set({ status: 'cancelled' }).where(eq(workflowRuns.id, runId));
      await cancelRemainingSteps(tx, runId);
    });
    await dispatcher.signalRunCancellation(runId);
    const key = runCancellationKey(runId);
    expect(await redis.get(key)).toBe('1');
    expect(await redis.ttl(key)).toBeGreaterThan(0);
    await vi.waitFor(() => expect(onAbort).toHaveBeenCalledOnce(), { timeout: 5000 });
    await processing;
    expect(await readSteps(runId)).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          nodeId: 'left',
          status: 'cancelled',
          error,
          leaseId: null,
          finishedAt: expect.any(Date),
        }),
        expect.objectContaining({ nodeId: 'right', status: 'cancelled' }),
        expect.objectContaining({ nodeId: 'child', status: 'cancelled' }),
      ]),
    );
    await processStepJob(job(runId, 'right'), redis, handler, { enqueue });
    expect(handler).toHaveBeenCalledOnce();
    expect(enqueue).not.toHaveBeenCalled();
  } finally {
    finish?.();
    await Promise.allSettled([
      processing,
      dispatcher.close(),
      redis.del(runCancellationKey(runId)),
    ]);
  }
}, 30000);

it('persists a Delay and wakes it on a new worker after the first job finishes', async () => {
  const runId = await seedRun('queued', 'succeeded');
  const first = job(runId, 'left');
  const resume = { ...first, resume: true as const };
  const input = { original: 42 };
  await db.update(workflowRuns).set({ input }).where(eq(workflowRuns.id, runId));
  const options = {
    prefix: `delay-test-${randomUUID()}`,
    connection: {
      ...stepRedisConnection(process.env),
      maxRetriesPerRequest: null,
      connectTimeout: 3000,
      retryStrategy: () => null,
    },
  };
  const dispatcher = new StepDispatcher(options);
  const queue = new Queue<StepJob>(stepQueueName, options);
  const initialWorker = new Worker<StepJob>(stepQueueName, null, { ...options, autorun: false });
  let resumeWorker: Worker<StepJob> | undefined;
  try {
    await dispatcher.enqueue([first]);
    const firstToken = randomUUID();
    const initial = await initialWorker.getNextJob(firstToken, { block: false });
    if (!initial) throw new Error('Expected the initial Delay job');
    await processStepJob(initial.data, redis, executeClaimedStep, dispatcher);
    await initial.moveToCompleted(null, firstToken, false);
    await initialWorker.close();

    const steps = await readSteps(runId);
    const waiting = steps.find(({ nodeId }) => nodeId === 'left');
    expect(waiting).toMatchObject({
      status: 'waiting',
      input,
      output: null,
      leaseId: null,
      leaseExpiresAt: null,
    });
    expect(
      steps.find(({ nodeId, iteration }) => nodeId === 'child' && iteration === 0)?.status,
    ).toBe('pending');
    expect(
      await db.query.workflowRuns.findFirst({ where: eq(workflowRuns.id, runId) }),
    ).toMatchObject({ status: 'waiting' });
    const wake = await queue.getJob(stepJobId(resume));
    if (!wake || !waiting?.resumeAt)
      throw new Error('Expected a saved wake-up time and delayed job');
    expect(wake.data).toEqual(resume);
    expect(wake.timestamp + wake.delay).toBe(waiting.resumeAt.getTime());
    expect(await wake.getState()).toBe('delayed');
    const completed = await queue.getJob(stepJobId(first));
    expect(await completed?.getState()).toBe('completed');

    resumeWorker = new Worker<StepJob>(stepQueueName, null, { ...options, autorun: false });
    const resumeToken = randomUUID();
    const resumed = await vi.waitFor(
      async () => {
        const next = await resumeWorker?.getNextJob(resumeToken, { block: false });
        if (!next) throw new Error('The wake-up job is not available yet');
        return next;
      },
      { timeout: 15000, interval: 200 },
    );
    expect(resumed.processedOn).toBeGreaterThanOrEqual(waiting.resumeAt.getTime());
    await processStepJob(resumed.data, redis, executeClaimedStep, dispatcher);
    await resumed.moveToCompleted(null, resumeToken, false);
    await processStepJob(resume, redis, executeClaimedStep, dispatcher);
    expect((await readSteps(runId)).find(({ nodeId }) => nodeId === 'left')).toMatchObject({
      status: 'succeeded',
      resumeAt: null,
      attempt: 1,
      output: input,
      startedAt: waiting.startedAt,
    });
    expect(await queue.getWaitingCount()).toBe(1);
    expect(await queue.getJob(stepJobId(job(runId, 'child')))).toBeDefined();
  } finally {
    await initialWorker.close();
    await resumeWorker?.close();
    await dispatcher.close();
    await queue.obliterate({ force: true });
    await queue.close();
  }
}, 60000);

it('keeps a Delay wake-up in PostgreSQL when publishing fails', async () => {
  const runId = await seedRun('queued', 'queued');
  const dispatcher = { enqueue: vi.fn().mockRejectedValueOnce(new Error('Redis unavailable')) };
  await expect(
    processStepJob(job(runId, 'left'), redis, executeClaimedStep, dispatcher),
  ).rejects.toThrow('Redis unavailable');
  expect((await readSteps(runId)).find(({ nodeId }) => nodeId === 'left')).toMatchObject({
    status: 'waiting',
    resumeAt: expect.any(Date),
    leaseId: null,
  });
  expect(
    await db.query.workflowRuns.findFirst({ where: eq(workflowRuns.id, runId) }),
  ).toMatchObject({ status: 'running' });
  await processStepJob(job(runId, 'right'), redis, () => success, dispatcher);
  expect(
    await db.query.workflowRuns.findFirst({ where: eq(workflowRuns.id, runId) }),
  ).toMatchObject({ status: 'waiting' });
  expect(dispatcher.enqueue).toHaveBeenCalledTimes(1);
}, 30000);

it('resumes a due Delay with the saved input and schedules its child once', async () => {
  const runId = await seedRun('waiting', 'succeeded', 'waiting');
  const resume = { ...job(runId, 'left'), resume: true as const };
  const dispatcher = { enqueue: vi.fn().mockResolvedValue(undefined) };
  const input = { original: 42 };
  const step = and(eq(stepRuns.runId, runId), eq(stepRuns.nodeId, 'left'));
  await db
    .update(stepRuns)
    .set({ input, resumeAt: new Date(Date.now() + 60_000) })
    .where(step);
  await processStepJob(resume, redis, executeClaimedStep, dispatcher);
  expect(dispatcher.enqueue).not.toHaveBeenCalled();
  await db
    .update(stepRuns)
    .set({ resumeAt: new Date(0) })
    .where(step);
  await processStepJob(resume, redis, executeClaimedStep, dispatcher);
  await processStepJob(resume, redis, executeClaimedStep, dispatcher);
  expect(dispatcher.enqueue).toHaveBeenCalledExactlyOnceWith([job(runId, 'child')]);
  expect((await readSteps(runId)).find(({ nodeId }) => nodeId === 'left')).toMatchObject({
    status: 'succeeded',
    resumeAt: null,
    output: input,
  });
  expect(
    await db.query.workflowRuns.findFirst({ where: eq(workflowRuns.id, runId) }),
  ).toMatchObject({ status: 'running' });
}, 30000);

it('waits for the run row lock before persisting a completion', async () => {
  const runId = await seedRun('running', 'succeeded');
  await db.transaction(async (owner) => {
    await owner.select().from(workflowRuns).where(eq(workflowRuns.id, runId)).for('update');
    await expect(
      db.transaction(async (tx) => {
        await tx.execute(sql`SET LOCAL lock_timeout = '500ms'`);
        return advance(tx, job(runId, 'left'), graph, success);
      }),
    ).rejects.toMatchObject({ cause: { code: '55P03' } });
  });
  expect(await readSteps(runId)).toEqual(
    expect.arrayContaining([
      expect.objectContaining({ nodeId: 'left', status: 'running', finishedAt: null }),
      expect.objectContaining({ nodeId: 'child', status: 'pending', iteration: 0 }),
    ]),
  );
}, 30000);

it('rolls back both completion and scheduling when the transaction fails', async () => {
  const runId = await seedRun('running', 'succeeded');
  const failure = new Error('transaction interrupted');
  await expect(
    db.transaction(async (tx) => {
      expect(await advance(tx, job(runId, 'left'), graph, success)).toEqual([job(runId, 'child')]);
      throw failure;
    }),
  ).rejects.toBe(failure);
  expect(await readSteps(runId)).toEqual(
    expect.arrayContaining([
      expect.objectContaining({ nodeId: 'left', status: 'running', finishedAt: null }),
      expect.objectContaining({ nodeId: 'child', status: 'pending', iteration: 0 }),
    ]),
  );
}, 30000);

it('enqueues one child after both parents commit, even with concurrent and duplicate deliveries', async () => {
  const runId = await seedRun('queued', 'queued');
  const options = {
    connection: stepRedisConnection(process.env),
    prefix: `advance-test-${randomUUID()}`,
  };
  const dispatcher = new StepDispatcher(options);
  const queue = new Queue<StepJob>(stepQueueName, options);
  const enqueue = vi.fn(async (jobs: StepJob[]) => {
    expect(await readSteps(runId)).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ nodeId: 'left', status: 'succeeded', output: success.output }),
        expect.objectContaining({ nodeId: 'right', status: 'succeeded', output: success.output }),
        expect.objectContaining({ nodeId: 'child', status: 'queued', iteration: 0 }),
        expect.objectContaining({ nodeId: 'child', status: 'pending', iteration: 1 }),
      ]),
    );
    await dispatcher.enqueue(jobs);
  });
  const finish = () => success;
  const left = job(runId, 'left');
  const right = job(runId, 'right');
  try {
    await Promise.all(
      [left, right, left].map((work) => processStepJob(work, redis, finish, { enqueue })),
    );
    expect(enqueue).toHaveBeenCalledExactlyOnceWith([job(runId, 'child')]);
    expect(await queue.getWaitingCount()).toBe(1);
    expect((await queue.getJob(stepJobId(job(runId, 'child'))))?.data).toEqual(job(runId, 'child'));
  } finally {
    await dispatcher.close();
    await queue.obliterate({ force: true });
    await queue.close();
  }
}, 60000);

it('fails the run and cancels outstanding steps while saving in-flight results', async () => {
  const cancelledId = await seedRun('running', 'succeeded', 'cancelled');
  const failedId = await seedRun('running', 'running');
  const outstanding = ['queued', 'waiting', 'retrying'];
  await db
    .insert(stepRuns)
    .values(outstanding.map((status) => ({ runId: failedId, nodeId: status, status })));
  const ready = await db.transaction(async (tx) => [
    ...(await advance(tx, job(cancelledId, 'left'), graph, success)),
    ...(await advance(tx, job(failedId, 'left'), graph, failure)),
  ]);
  expect(ready).toEqual([]);
  expect(
    await db.query.workflowRuns.findFirst({ where: eq(workflowRuns.id, cancelledId) }),
  ).toMatchObject({ status: 'cancelled' });
  const failedRun = await db.query.workflowRuns.findFirst({ where: eq(workflowRuns.id, failedId) });
  expect(failedRun).toMatchObject({ status: 'failed', finishedAt: expect.any(Date) });
  const pending = expect.objectContaining({ nodeId: 'child', status: 'pending', iteration: 0 });
  expect(await readSteps(cancelledId)).toEqual(
    expect.arrayContaining([
      pending,
      expect.objectContaining({ nodeId: 'left', status: 'cancelled', output: success.output }),
    ]),
  );
  expect(await readSteps(failedId)).toEqual(
    expect.arrayContaining([
      ...['child', ...outstanding].map((nodeId) =>
        expect.objectContaining({
          nodeId,
          status: 'cancelled',
          finishedAt: expect.any(Date),
        }),
      ),
      expect.objectContaining({ nodeId: 'child', iteration: 1, status: 'cancelled' }),
      expect.objectContaining({ nodeId: 'right', status: 'running' }),
      expect.objectContaining({
        nodeId: 'left',
        status: 'failed',
        error: failure.error,
        finishedAt: expect.any(Date),
      }),
    ]),
  );
  expect(await db.transaction((tx) => advance(tx, job(failedId, 'right'), graph, success))).toEqual(
    [],
  );
  expect(await readSteps(failedId)).toContainEqual(
    expect.objectContaining({ nodeId: 'right', status: 'succeeded' }),
  );
  expect(await db.query.workflowRuns.findFirst({ where: eq(workflowRuns.id, failedId) })).toEqual(
    failedRun,
  );
}, 30000);

it('finishes only after the last iteration and ignores a duplicate completion', async () => {
  const runId = await seedRun('succeeded', 'succeeded');
  await db
    .update(stepRuns)
    .set({ status: 'running' })
    .where(and(eq(stepRuns.runId, runId), eq(stepRuns.nodeId, 'child')));
  const first = job(runId, 'child');
  const last = { ...first, iteration: 1 };

  expect(await db.transaction((tx) => advance(tx, first, graph, success))).toEqual([]);
  expect(
    await db.query.workflowRuns.findFirst({ where: eq(workflowRuns.id, runId) }),
  ).toMatchObject({
    status: 'running',
    finishedAt: null,
  });
  expect(await db.transaction((tx) => advance(tx, last, graph, success))).toEqual([]);
  const finished = await db.query.workflowRuns.findFirst({ where: eq(workflowRuns.id, runId) });
  expect(finished).toMatchObject({ status: 'succeeded', finishedAt: expect.any(Date) });

  expect(await db.transaction((tx) => advance(tx, last, graph, failure))).toEqual([]);
  expect(await db.query.workflowRuns.findFirst({ where: eq(workflowRuns.id, runId) })).toEqual(
    finished,
  );
}, 30000);

it('completes a run with skipped branches and a tolerated failure', async () => {
  const routing = {
    nodes: [
      { id: 'trigger', data: { nodeType: 'manual-trigger' } },
      { id: 'choose', data: { nodeType: 'condition', config: { expression: 'true' } } },
      { id: 'other', data: { nodeType: 'delay', settings: { continueOnError: true } } },
      ...['selected', 'rejected', 'tail', 'shared'].map((id) => ({
        id,
        data: { nodeType: 'delay' },
      })),
      { id: 'all', data: { nodeType: 'merge' } },
      ...['any', 'skip-any'].map((id) => ({
        id,
        data: { nodeType: 'merge', config: { mode: 'any' } },
      })),
    ],
    edges: [
      { id: '1', source: 'trigger', target: 'choose' },
      { id: '2', source: 'trigger', target: 'other' },
      { id: '3', source: 'choose', target: 'selected', sourceHandle: 'true' },
      { id: '4', source: 'choose', target: 'rejected', sourceHandle: 'false' },
      { id: '5', source: 'choose', target: 'shared', sourceHandle: 'false' },
      { id: '6', source: 'rejected', target: 'tail' },
      { id: '7', source: 'tail', target: 'skip-any' },
      { id: '8', source: 'tail', target: 'all' },
      { id: '9', source: 'selected', target: 'all' },
      { id: '10', source: 'selected', target: 'any' },
      { id: '11', source: 'other', target: 'any' },
      { id: '12', source: 'other', target: 'shared' },
    ],
  };
  const runId = randomUUID();
  await db.transaction(async (tx) => {
    await tx
      .insert(workflowVersions)
      .values({ id: routingVersionId, workflowId, version: 2, definition: routing });
    await tx
      .insert(workflowRuns)
      .values({ id: runId, workflowId, workflowVersionId: routingVersionId, status: 'queued' });
    await tx.insert(stepRuns).values(
      routing.nodes.map(({ id: nodeId }) => ({
        runId,
        nodeId,
        status:
          nodeId === 'trigger'
            ? 'succeeded'
            : ['choose', 'other'].includes(nodeId)
              ? 'queued'
              : 'pending',
      })),
    );
  });
  runIds.push(runId);
  const dispatch = { enqueue: vi.fn().mockResolvedValue(undefined) };
  await processStepJob(
    job(runId, 'choose'),
    redis,
    () => ({ ...success, branch: 'true' }),
    dispatch,
  );
  const first = await readSteps(runId);
  expect(first).toContainEqual(
    expect.objectContaining({ nodeId: 'choose', branch: 'true', output: success.output }),
  );
  expect(
    first
      .filter(({ status }) => status === 'skipped')
      .map(({ nodeId }) => nodeId)
      .sort(),
  ).toEqual(['rejected', 'skip-any', 'tail']);
  expect(first.find(({ nodeId }) => nodeId === 'shared')?.status).toBe('pending');
  expect(dispatch.enqueue).toHaveBeenCalledExactlyOnceWith([job(runId, 'selected')]);

  await processStepJob(job(runId, 'other'), redis, () => failure, dispatch);
  expect(dispatch.enqueue).toHaveBeenNthCalledWith(
    2,
    expect.arrayContaining([job(runId, 'any'), job(runId, 'shared')]),
  );
  expect(await readSteps(runId)).toEqual(
    expect.arrayContaining([
      expect.objectContaining({ nodeId: 'all', status: 'pending' }),
      expect.objectContaining({
        nodeId: 'other',
        status: 'failed',
        error: failure.error,
        output: { error: failure.error },
      }),
    ]),
  );

  await processStepJob(job(runId, 'selected'), redis, () => success, dispatch);
  expect(dispatch.enqueue).toHaveBeenCalledTimes(3);
  expect(dispatch.enqueue).toHaveBeenNthCalledWith(3, [job(runId, 'all')]);

  await Promise.all(
    ['any', 'all', 'shared'].map((nodeId) =>
      processStepJob(job(runId, nodeId), redis, () => success, dispatch),
    ),
  );
  expect(
    await db.query.workflowRuns.findFirst({ where: eq(workflowRuns.id, runId) }),
  ).toMatchObject({
    status: 'succeeded',
    finishedAt: expect.any(Date),
  });
  expect(dispatch.enqueue).toHaveBeenCalledTimes(3);
}, 60000);
