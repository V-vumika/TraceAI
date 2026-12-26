const assert = require('node:assert/strict');
const { spawn } = require('node:child_process');
const { randomInt } = require('node:crypto');
const { createRequire } = require('node:module');
const { resolve } = require('node:path');
const { setTimeout: delay } = require('node:timers/promises');
const { pathToFileURL } = require('node:url');
const { createMockService } = require('./mock-service.cjs');
const {
  installStepSuccessLog,
  saveMockCalls,
  verifyCrashInvariants,
} = require('./crash-invariants.cjs');

const root = resolve(__dirname, '../..');
const workerDirectory = resolve(root, 'apps/worker');
const children = new Set();

function localUrl(name, protocols) {
  assert.ok(process.env[name], `Set ${name} to a disposable local service for this benchmark`);
  const url = new URL(process.env[name]);
  assert.ok(
    protocols.includes(url.protocol) && ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname),
    `${name} must point to a local service`,
  );
  return url;
}

function launch(name, args, cwd, env = process.env, startMessage) {
  const child = spawn(process.execPath, args, {
    cwd,
    env,
    stdio: startMessage ? ['inherit', 'inherit', 'inherit', 'ipc'] : 'inherit',
    windowsHide: true,
  });
  const exited = new Promise((complete) => {
    child.once('error', (error) => complete({ name, error }));
    child.once('close', (code, signal) => complete({ name, code, signal }));
  });
  const started = startMessage
    ? new Promise((complete) => {
        child.once('message', (message) => {
          if (message === startMessage) complete({ started: true });
        });
      })
    : undefined;
  const processHandle = { child, exited, started };
  children.add(processHandle);
  void exited.then(() => children.delete(processHandle));
  return processHandle;
}

function launchWorker(slot, chat) {
  const env = { ...process.env, PGAPPNAME: `chaos-worker-${slot}` };
  const counter = pathToFileURL(resolve(__dirname, 'count-mock-calls.cjs')).href;
  const preload = ['--import', 'tsx', '--import', counter];
  const worker = launch(
    `worker ${slot + 1}`,
    [
      ...preload,
      '--input-type=module',
      '--eval',
      "await import('./src/main.ts'); process.send('worker-started');",
    ],
    workerDirectory,
    env,
    'worker-started',
  );
  worker.child.on('message', async (message) => {
    if (message === 'worker-started') return;
    const { id, request, idempotencyKey } = message;
    let response;
    try {
      response = { id, result: await chat(request, idempotencyKey) };
    } catch (error) {
      response = { id, error: error.message };
    }
    // The caller may have been killed while the provider was working.
    if (worker.child.connected) worker.child.send(response, () => {});
  });
  return worker;
}

async function stopChildProcesses() {
  await Promise.all(
    [...children].map(({ child, exited }) => {
      child.kill('SIGKILL');
      return exited;
    }),
  );
}

async function runWithCrashes(benchmark, scheduler, workers, runCount, client, chat) {
  let started;
  let intervalMs;
  let nextCrashAt;
  let crashes = 0;
  const benchmarkFinished = benchmark.exited.then((result) => ({ benchmark: result }));
  const planCrash = () => {
    intervalMs = randomInt(5_000, 15_001);
    nextCrashAt = performance.now() + intervalMs;
  };
  while (true) {
    const result = await Promise.race([
      benchmarkFinished,
      scheduler.exited,
      ...workers.map(({ exited }) => exited),
      nextCrashAt === undefined
        ? benchmark.started
        : delay(Math.max(0, nextCrashAt - performance.now()), null, { ref: false }),
    ]);
    if (result?.started) {
      started = performance.now();
      planCrash();
      continue;
    }
    if (result?.benchmark) {
      const { code, error } = result.benchmark;
      if (error) throw error;
      assert.equal(code, 0, `The ${runCount}-run workload failed`);
      return crashes;
    }
    if (result) {
      throw (
        result.error ??
        new Error(`${result.name} exited unexpectedly (${result.signal ?? result.code})`)
      );
    }

    const slot = randomInt(workers.length);
    const victim = workers[slot];
    await client`insert into traceai_bench.crashes (worker) values (${'chaos-worker-' + slot})`;
    const elapsed = ((performance.now() - started) / 1_000).toFixed(1);
    assert.ok(victim.child.kill('SIGKILL'), `Could not terminate worker ${slot + 1}`);
    await victim.exited;
    crashes++;
    workers[slot] = launchWorker(slot, chat);
    console.log(
      `Worker crash ${crashes} at ${elapsed}s (scheduled after ${intervalMs} ms). ` +
        `Replaced PID ${victim.child.pid} with ${workers[slot].child.pid}.`,
    );
    planCrash();
  }
}

async function main() {
  localUrl('DATABASE_URL', ['postgres:', 'postgresql:']);
  const redisUrl = localUrl('REDIS_URL', ['redis:', 'rediss:']);
  assert.match(redisUrl.pathname, /^\/[1-9]\d*$/, 'Use a dedicated, non-default Redis database');
  const runCount = Number(process.env.TRACEAI_CHAOS_RUNS ?? 1_000);
  assert.ok(
    Number.isSafeInteger(runCount) && runCount >= 1_000,
    'TRACEAI_CHAOS_RUNS must be an integer of at least 1,000',
  );
  const workerCount = Number(process.env.TRACEAI_CHAOS_WORKERS ?? 3);
  assert.ok(
    Number.isSafeInteger(workerCount) && workerCount >= 2,
    'TRACEAI_CHAOS_WORKERS must be an integer of at least two',
  );

  process.env.NODE_ENV = 'test';
  process.env.OTEL_SDK_DISABLED = 'true';
  process.env.METRICS_HOST = '127.0.0.1';
  process.env.WORKER_METRICS_PORT = '0';
  process.env.SCHEDULER_METRICS_PORT = '0';
  const { client } = require('../../packages/db/src/client.ts');
  const Redis = createRequire(resolve(workerDirectory, 'package.json'))('ioredis');
  const redis = new Redis(redisUrl.toString(), {
    lazyConnect: true,
    connectTimeout: 5_000,
    commandTimeout: 5_000,
    retryStrategy: () => null,
  });
  let app;
  try {
    const [database] = await client`select exists(select 1 from workflows) as occupied`;
    assert.equal(database.occupied, false, 'Use a migrated PostgreSQL database without workflows');
    await redis.connect();
    assert.equal(await redis.dbsize(), 0, 'Use an empty Redis database');
    await client.begin(installStepSuccessLog);

    ({ app } = require('../../apps/api/src/server.ts'));
    app.log.level = 'warn';
    const baseUrl = await app.listen({ host: '127.0.0.1', port: 0 });
    const scheduler = launch(
      'scheduler',
      ['--import', 'tsx', 'src/main.ts'],
      resolve(root, 'apps/scheduler'),
    );
    const { MockProvider } = createRequire(resolve(workerDirectory, 'package.json'))(
      '@traceai/llm',
    );
    const chat = createMockService(new MockProvider(), redis);
    const workers = [];
    for (let slot = 0; slot < workerCount; slot++) {
      const worker = launchWorker(slot, chat);
      const ready = await Promise.race([
        worker.started,
        worker.exited,
        scheduler.exited,
        delay(60_000, null, { ref: false }),
      ]);
      if (ready?.error) throw ready.error;
      assert.ok(ready?.started, `${ready?.name ?? `Worker ${slot + 1}`} did not start`);
      workers.push(worker);
    }
    const benchmark = launch(
      'benchmark',
      [resolve(__dirname, 'mock-workflow.mjs'), '--worker-crashes'],
      root,
      { ...process.env, TRACEAI_BENCH_API_URL: baseUrl, TRACEAI_CHAOS_RUNS: String(runCount) },
      'workload-started',
    );

    let crashes;
    try {
      crashes = await runWithCrashes(benchmark, scheduler, workers, runCount, client, chat);
    } finally {
      // Preserve evidence even if an API assertion or the workload deadline fails.
      await stopChildProcesses();
      await saveMockCalls(client, redis);
      const report = await verifyCrashInvariants(client, runCount);
      console.log('Crash report', JSON.stringify(report));
    }
    assert.ok(crashes > 0, 'The workload finished before the first worker crash');
    console.log(`Worker crash benchmark passed with ${crashes} terminations and replacements.`);
  } finally {
    await stopChildProcesses();
    await app?.close();
    redis.disconnect();
    await client.end();
  }
}

process.exitCode = 1;
main().then(
  () => {
    process.exitCode = 0;
  },
  (error) => console.error(error),
);
