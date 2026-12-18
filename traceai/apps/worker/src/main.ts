import { client } from '@traceai/db';
import { createRunEventPublisher, StepDispatcher, stepRedisConnection } from '@traceai/engine';
import { startTelemetry } from '@traceai/telemetry';
import { createWorkerMetrics, startMetricsServer } from '@traceai/telemetry/metrics';
import { createGraphRedis } from './graph-cache';
import { localWorkerKeyring } from './credentials';
import { executeClaimedStep } from './execute-step';
import { runSlackAlerts } from './slack-alerts';
import { createSlackSender } from './slack-webhook';
import { createStepWorker } from './worker';
import { defaultWorkspaceStepConcurrency } from './workspace-semaphore';

const workspaceConcurrency = Number(
  process.env.WORKSPACE_STEP_CONCURRENCY ?? defaultWorkspaceStepConcurrency,
);
if (!Number.isSafeInteger(workspaceConcurrency) || workspaceConcurrency < 1) {
  throw new Error('WORKSPACE_STEP_CONCURRENCY must be a positive integer.');
}

const stopTelemetry = startTelemetry('traceai-worker');
const metrics = createWorkerMetrics();
const metricsServer = startMetricsServer(metrics, Number(process.env.WORKER_METRICS_PORT ?? 9401), process.env.METRICS_HOST);
const graphRedis = createGraphRedis(process.env);
graphRedis.on('error', (error) => console.warn('Graph cache connection error', error.message));
const connection = stepRedisConnection(process.env);
const dispatcher = new StepDispatcher({ connection });
const runEvents = createRunEventPublisher(process.env);
const credentialKeyring = localWorkerKeyring(process.env.MASTER_KEY);
const slackShutdown = new AbortController();
const slackWork = credentialKeyring
  ? runSlackAlerts(createSlackSender(process.env.WEB_ORIGIN || 'http://localhost:3000', credentialKeyring), slackShutdown.signal)
  : Promise.resolve();
const worker = createStepWorker(
  { connection: { ...connection, maxRetriesPerRequest: null } },
  graphRedis,
  (step, job, graph, signal) =>
    executeClaimedStep(
      step,
      job,
      graph,
      signal,
      process.env.TRACEAI_OPENAI_API_KEY,
      credentialKeyring,
    ),
  dispatcher,
  workspaceConcurrency,
  runEvents.publish,
  metrics,
);

worker.on('error', (error) => console.error('Worker connection error', error));
worker.on('failed', (job, error) => console.error('Step job failed', job?.id, error));
worker.on('stalled', () => metrics.stalled.inc());

async function shutdown() {
  metricsServer.close();
  slackShutdown.abort();
  try {
    await Promise.all([worker.close(), slackWork]);
  } finally {
    graphRedis.disconnect();
    runEvents.close();
    await Promise.all([dispatcher.close(), client.end(), stopTelemetry?.()]);
  }
}

process.once('SIGINT', shutdown);
process.once('SIGTERM', shutdown);
