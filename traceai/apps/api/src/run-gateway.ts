import type { WebSocket, WebsocketPluginOptions } from '@fastify/websocket';
import type { FastifyPluginAsync, FastifyRequest } from 'fastify';
import { Redis } from 'ioredis';
import { z } from 'zod';
import { runEventChannel, stepRedisConnection } from '@traceai/engine';
import { canReadRun } from './runs';

const path = '/api/v1/runs/live';
const protocol = 'traceai.run-events.v1';
export const runGatewayWebsocketOptions: WebsocketPluginOptions = {
  options: {
    maxPayload: 1024,
    handleProtocols: (protocols) => (protocols.has(protocol) ? protocol : false),
  },
};
const claims = z.object({
  sub: z.uuid(),
  exp: z.number().int().positive(),
  type: z.undefined().optional(),
});
const command = z.strictObject({ type: z.enum(['subscribe', 'unsubscribe']), runId: z.uuid() });
const event = z.discriminatedUnion('type', [
  z.object({
    type: z.literal('run.updated'),
    runId: z.uuid(),
    status: z.string(),
    finishedAt: z.iso.datetime().nullable(),
  }),
  z.object({
    type: z.literal('step.updated'),
    runId: z.uuid(),
    stepId: z.uuid(),
    nodeId: z.string(),
    status: z.string(),
    attempt: z.number().int(),
    iteration: z.number().int(),
    durationMs: z.number().nullable(),
  }),
]);

function parseJson(text: string): unknown {
  try {
    return JSON.parse(text) as unknown;
  } catch {
    return undefined;
  }
}

function readToken({
  authorization,
  'sec-websocket-protocol': offered,
}: FastifyRequest['headers']) {
  if (authorization !== undefined) return /^Bearer (\S+)$/i.exec(authorization)?.[1];
  const protocols =
    typeof offered === 'string' ? offered.split(',').map((value) => value.trim()) : [];
  if (!protocols.includes(protocol)) return;
  const credentials = protocols.filter((value) => value.startsWith('bearer.'));
  return credentials.length === 1 ? credentials[0]?.slice('bearer.'.length) : undefined;
}

function send(socket: WebSocket, payload: object) {
  if (socket.readyState !== socket.OPEN) return;
  if (socket.bufferedAmount > 64 * 1024) {
    socket.terminate();
    return;
  }
  socket.send(JSON.stringify(payload));
}

export const runGateway: FastifyPluginAsync<{ origin: string }> = async (app, { origin }) => {
  const connection = stepRedisConnection(process.env);
  const options = {
    lazyConnect: true,
    enableOfflineQueue: false,
    autoResubscribe: false,
    autoResendUnfulfilledCommands: false,
    connectTimeout: 2_000,
    commandTimeout: 2_000,
    maxRetriesPerRequest: 0,
  };
  const redis = connection.url
    ? new Redis(connection.url, options)
    : new Redis({ ...connection, ...options });
  const sessions = new WeakMap<FastifyRequest, z.infer<typeof claims>>();
  const channels = new Map<string, { sockets: Set<WebSocket>; ready: Promise<unknown> }>();
  let connecting: Promise<void> | undefined;

  redis.on('error', (error) =>
    app.log.warn({ message: error.message }, 'Run event subscriber error'),
  );
  redis.on('close', () => {
    const groups = [...channels.values()];
    channels.clear();
    for (const { sockets } of groups) {
      for (const socket of sockets) socket.close(1011, 'Run event connection lost');
    }
  });

  redis.on('message', (channel, message) => {
    const group = channels.get(channel);
    if (!group) return;
    const parsed = event.safeParse(parseJson(message));
    if (!parsed.success || runEventChannel(parsed.data.runId) !== channel) return;
    for (const socket of group.sockets) send(socket, parsed.data);
  });

  function unsubscribe(channel: string, socket: WebSocket) {
    const group = channels.get(channel);
    if (!group?.sockets.delete(socket) || group.sockets.size > 0) return;
    channels.delete(channel);
    // Redis receives commands on this connection in order, including a concurrent new subscription.
    void redis.unsubscribe(channel).catch(() => {
      if (redis.status === 'ready') redis.disconnect(true);
    });
  }

  app.addHook('onClose', async () => redis.disconnect());

  app.get(
    path,
    {
      websocket: true,
      preValidation: async (request, reply) => {
        if (request.headers.origin !== undefined && request.headers.origin !== origin) {
          return reply
            .code(403)
            .type('application/problem+json')
            .send({ status: 403, title: 'Forbidden' });
        }
        try {
          const token = readToken(request.headers);
          if (token) {
            sessions.set(request, claims.parse(app.jwt.verify(token)));
            return;
          }
        } catch {
          // Use the same response for invalid credentials and a missing token.
        }
        return reply
          .code(401)
          .type('application/problem+json')
          .send({ status: 401, title: 'Unauthorized' });
      },
    },
    (socket, request) => {
      const session = sessions.get(request);
      if (!session) return socket.close(1008, 'Authentication required');
      const { sub: userId, exp } = session;

      const watched = new Set<string>();
      let busy = false;
      const expiry = setTimeout(
        () => socket.close(1008, 'Access token expired'),
        Math.min(2_147_483_647, Math.max(0, exp * 1000 - Date.now())),
      ).unref();
      socket.on('error', () => socket.terminate());
      socket.once('close', () => {
        clearTimeout(expiry);
        for (const channel of watched) unsubscribe(channel, socket);
        watched.clear();
      });

      async function handle(text: string) {
        const parsed = command.safeParse(parseJson(text));
        if (!parsed.success) return send(socket, { type: 'error', code: 'invalid_message' });
        const runId = parsed.data.runId.toLowerCase();
        const channel = runEventChannel(runId);
        if (parsed.data.type === 'unsubscribe') {
          watched.delete(channel);
          unsubscribe(channel, socket);
          return send(socket, { type: 'unsubscribed', runId });
        }
        if (!(await canReadRun(runId, { userId }))) {
          watched.delete(channel);
          unsubscribe(channel, socket);
          return send(socket, { type: 'error', code: 'run_not_found', runId });
        }
        if (!watched.has(channel)) {
          if (watched.size >= 32)
            return send(socket, { type: 'error', code: 'subscription_limit', runId });
          if (redis.status === 'wait') {
            connecting = redis.connect().finally(() => {
              connecting = undefined;
            });
          }
          await connecting;
          if (socket.readyState !== socket.OPEN) return;
          let group = channels.get(channel);
          if (!group) {
            group = { sockets: new Set(), ready: redis.subscribe(channel) };
            channels.set(channel, group);
          }
          group.sockets.add(socket);
          watched.add(channel);
          try {
            await group.ready;
          } catch (error) {
            watched.delete(channel);
            unsubscribe(channel, socket);
            throw error;
          }
        }
        send(socket, { type: 'subscribed', runId });
      }

      socket.on('message', (data, binary) => {
        if (binary) return send(socket, { type: 'error', code: 'invalid_message' });
        if (busy) return send(socket, { type: 'error', code: 'request_pending' });
        busy = true;
        void handle(data.toString())
          .catch((error: unknown) => {
            request.log.warn(
              { message: error instanceof Error ? error.message : 'Unknown error' },
              'Run subscription failed',
            );
            send(socket, { type: 'error', code: 'subscription_unavailable' });
          })
          .finally(() => {
            busy = false;
          });
      });
    },
  );
};
