import { Redis } from 'ioredis';
import { stepRedisConnection } from './dispatcher';

export function runEventChannel(runId: string): string {
  return `run:${runId}`;
}

export function createRunEventPublisher(env: NodeJS.ProcessEnv) {
  const options = {
    lazyConnect: true,
    connectTimeout: 2_000,
    commandTimeout: 1_000,
    enableOfflineQueue: false,
    autoResendUnfulfilledCommands: false,
    maxRetriesPerRequest: 0,
  };
  const connection = stepRedisConnection(env);
  const redis = connection.url
    ? new Redis(connection.url, options)
    : new Redis({ ...options, ...connection });
  let connecting: Promise<void> | undefined;

  return {
    async publish(events: readonly { runId: string }[]): Promise<void> {
      if (redis.status === 'wait') {
        connecting = redis.connect().finally(() => {
          connecting = undefined;
        });
      }
      await connecting;
      const pipeline = redis.pipeline();
      for (const event of events) {
        pipeline.publish(runEventChannel(event.runId), JSON.stringify(event));
      }
      const results = await pipeline.exec();
      const failure = results?.find(([error]) => error)?.[0];
      if (failure) throw failure;
    },
    close() {
      redis.disconnect();
    },
  };
}
