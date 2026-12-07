const assert = require('node:assert/strict');
const { spawn } = require('node:child_process');
const { randomInt } = require('node:crypto');
const { createRequire } = require('node:module');
const { resolve } = require('node:path');
const { setTimeout: delay } = require('node:timers/promises');
const { installStepSuccessLog, verifyCrashInvariants } = require('./crash-invariants.cjs');

const root = resolve(__dirname, '../..');
const workerDirectory = resolve(root, 'apps/worker');
const workerCount = 3;
const intervalMs = 10_000;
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

function launch(name, args, cwd, env = process.env) {
  const child = spawn(process.execPath, args, {
    cwd,
    env,
    stdio: 'inherit',
    windowsHide: true,
  });
  const exited = new Promise((complete) => {
    child.once('error', (error) => complete({ name, error }));
    child.once('close', (code, signal) => complete({ name, code, signal }));
  });
  const processHandle = { child, exited };
  children.add(processHandle);
  void exited.then(() => children.delete(processHandle));
  return processHandle;
}

function launchWorker(slot) {
  return launch(`worker ${slot + 1}`, ['--import', 'tsx', 'src/main.ts'], workerDirectory);
}

async function stopChildProcesses() {
  await Promise.all(
    [...children].map(({ child, exited }) => {
      child.kill('SIGKILL');
      return exited;
    }),
  );
}

async function runWithCrashes(benchmark, scheduler, workers) {
  const started = performance.now();
  let nextCrashAt = started + intervalMs;
  let crashes = 0;
  const benchmarkFinished = benchmark.exited.then((result) => ({ benchmark: result }));
  while (true) {
    const result = await Promise.race([
      benchmarkFinished,
      scheduler.exited,
      ...workers.map(({ exited }) => exited),
      delay(Math.max(0, nextCrashAt - performance.now()), null, { ref: false }),
    ]);
    if (result?.benchmark) {
      const { code, error } = result.benchmark;
      if (error) throw error;
      assert.equal(code, 0, 'The 200-run workload failed');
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
    const elapsed = ((performance.now() - started) / 1_000).toFixed(1);
    assert.ok(victim.child.kill('SIGKILL'), `Could not terminate worker ${slot + 1}`);
    await victim.exited;
    crashes++;
    workers[slot] = launchWorker(slot);
    console.log(
      `Worker crash ${crashes} at ${elapsed}s. Replaced PID ${victim.child.pid} with ${workers[slot].child.pid}.`,
    );
    nextCrashAt += intervalMs;
  }
}

async function main() {
  localUrl('DATABASE_URL', ['postgres:', 'postgresql:']);
  const redisUrl = localUrl('REDIS_URL', ['redis:', 'rediss:']);
  assert.match(redisUrl.pathname, /^\/[1-9]\d*$/, 'Use a dedicated, non-default Redis database');

  process.env.NODE_ENV = 'test';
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
    await installStepSuccessLog(client);

    ({ app } = require('../../apps/api/src/server.ts'));
    app.log.level = 'warn';
    const baseUrl = await app.listen({ host: '127.0.0.1', port: 0 });
    const scheduler = launch(
      'scheduler',
      ['--import', 'tsx', 'src/main.ts'],
      resolve(root, 'apps/scheduler'),
    );
    const workers = Array.from({ length: workerCount }, (_, slot) => launchWorker(slot));
    const benchmark = launch(
      'benchmark',
      [resolve(__dirname, 'mock-workflow.mjs'), '--worker-crashes'],
      root,
      { ...process.env, TRACEAI_BENCH_API_URL: baseUrl },
    );

    const crashes = await runWithCrashes(benchmark, scheduler, workers);
    assert.ok(crashes > 0, 'The workload finished before the first worker crash');
    await stopChildProcesses();
    const invariants = await verifyCrashInvariants(client, {
      expectedRuns: 200,
      expectedSteps: 2000,
    });
    console.log('Crash invariants passed', JSON.stringify(invariants));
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
