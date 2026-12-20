import { existsSync } from 'node:fs';
import { resolve } from 'node:path';
import { createRunEventPublisher, StepDispatcher, stepRedisConnection } from '@traceai/engine';
import { OpenAIProvider } from '@traceai/llm';
import { startTelemetry } from '@traceai/telemetry';
import { createSchedulerMetrics, startMetricsServer } from '@traceai/telemetry/metrics';
import { Redis } from 'ioredis';
import { createAlertMetricReader } from './alert-metrics';
import { createEvalJudge } from './eval-judge';
import { runLeaderElection } from './leader-election';

async function main() {
  const envPath = resolve(__dirname, '../../../.env');
  if (existsSync(envPath)) process.loadEnvFile(envPath);
  const { client } = await import('@traceai/db');
  const { runReconciler } = await import('./reconciler');
  const { runSchedules } = await import('./schedules');
  const { runEvaluations } = await import('./evals');
  const { runAlertEvaluator } = await import('./alerts');
  const judge = createEvalJudge(new OpenAIProvider(), process.env.TRACEAI_EVAL_JUDGE_OPENAI_API_KEY);
  const stopTelemetry = startTelemetry('traceai-scheduler');
  const readAlertMetric = createAlertMetricReader({
    endpoint: process.env.CLICKHOUSE_URL ||
      `http://${process.env.CLICKHOUSE_HOST ?? '127.0.0.1'}:${process.env.CLICKHOUSE_HTTP_PORT ?? '8123'}`,
    user: process.env.CLICKHOUSE_USER ?? 'traceai',
    password: process.env.CLICKHOUSE_PASSWORD ?? 'traceai',
  });

  const options = {
    lazyConnect: true,
    connectTimeout: 3_000,
    commandTimeout: 3_000,
    enableOfflineQueue: false,
    autoResendUnfulfilledCommands: false,
    maxRetriesPerRequest: 0,
  };
  const redis = process.env.REDIS_URL
    ? new Redis(process.env.REDIS_URL, options)
    : new Redis({
        ...options,
        host: process.env.REDIS_HOST ?? '127.0.0.1',
        port: Number(process.env.REDIS_PORT ?? 6379),
      });

  const shutdown = new AbortController();
  const runEvents = createRunEventPublisher(process.env);
  const dispatcherOptions = {
    connection: {
      ...stepRedisConnection(process.env),
      ...options,
      lazyConnect: false,
      retryStrategy: () => null,
    },
  };
  const dispatcher = new StepDispatcher(dispatcherOptions);
  const metricsDispatcher = new StepDispatcher(dispatcherOptions);
  const metrics = createSchedulerMetrics(() => metricsDispatcher.readJobCounts());
  const metricsServer = startMetricsServer(metrics, Number(process.env.SCHEDULER_METRICS_PORT ?? 9402), process.env.METRICS_HOST);
  let leadershipWork = Promise.resolve();
  const stop = () => shutdown.abort();
  process.once('SIGINT', stop);
  process.once('SIGTERM', stop);
  try {
    // Redis retries the connection in the background after an initial failure.
    await redis.connect().catch(() => undefined);
    await runLeaderElection(redis, {
      signal: shutdown.signal,
      onLeadership: (signal) => {
        console.info('Scheduler acquired leadership');
        signal.addEventListener('abort', () => console.info('Scheduler gave up leadership'), {
          once: true,
        });
        leadershipWork = leadershipWork
          .then(async () => {
            await Promise.all([
              runReconciler(dispatcher, signal, runEvents.publish, metrics.repairs),
              runSchedules(dispatcher, signal, runEvents.publish),
              runEvaluations(dispatcher, signal, runEvents.publish, judge),
              runAlertEvaluator(readAlertMetric, signal),
            ]);
          })
          .catch((error: unknown) => {
            console.error('Scheduler work stopped', error);
          });
      },
      onError: () => console.warn('Scheduler could not confirm its Redis lease'),
    });
  } finally {
    metricsServer.close();
    redis.disconnect();
    await leadershipWork;
    runEvents.close();
    await Promise.all([dispatcher.close(), metricsDispatcher.close(), client.end(), stopTelemetry?.()]);
    process.off('SIGINT', stop);
    process.off('SIGTERM', stop);
  }
}

void main().catch((error: unknown) => {
  console.error('Scheduler stopped', error);
  process.exitCode = 1;
});
