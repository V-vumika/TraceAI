import { client } from '@traceai/db';
import { StepDispatcher, stepRedisConnection } from '@traceai/engine';
import { createGraphRedis } from './graph-cache';
import { executeClaimedStep } from './execute-step';
import { createStepWorker } from './worker';
import { defaultWorkspaceStepConcurrency } from './workspace-semaphore';

const workspaceConcurrency = Number(
  process.env.WORKSPACE_STEP_CONCURRENCY ?? defaultWorkspaceStepConcurrency,
);
if (!Number.isSafeInteger(workspaceConcurrency) || workspaceConcurrency < 1) {
  throw new Error('WORKSPACE_STEP_CONCURRENCY must be a positive integer.');
}

const graphRedis = createGraphRedis(process.env);
graphRedis.on('error', (error) => console.warn('Graph cache connection error', error.message));
const connection = stepRedisConnection(process.env);
const dispatcher = new StepDispatcher({ connection });
const worker = createStepWorker(
  { connection: { ...connection, maxRetriesPerRequest: null } },
  graphRedis,
  (step, job, graph, signal) =>
    executeClaimedStep(step, job, graph, signal, process.env.TRACEAI_OPENAI_API_KEY),
  dispatcher,
  workspaceConcurrency,
);

worker.on('error', (error) => console.error('Worker connection error', error));
worker.on('failed', (job, error) => console.error('Step job failed', job?.id, error));

async function shutdown() {
  try {
    await worker.close();
  } finally {
    graphRedis.disconnect();
    await Promise.all([dispatcher.close(), client.end()]);
  }
}

process.once('SIGINT', shutdown);
process.once('SIGTERM', shutdown);
