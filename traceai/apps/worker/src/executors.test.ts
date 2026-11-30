import { lookup } from 'node:dns';
import { EventEmitter } from 'node:events';
import type { ClientRequest, IncomingMessage, RequestOptions } from 'node:http';
import { request as httpsRequest } from 'node:https';
import { Readable } from 'node:stream';
import type { ExecContext } from '@traceai/engine';
import { afterEach, expect, it, vi } from 'vitest';
import { executeNode } from './executors';

vi.mock('node:dns', { spy: true });
vi.mock('node:https', { spy: true });

const http = vi.mocked(httpsRequest);
const dns = vi.mocked(lookup);

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  http.mockReset();
  dns.mockReset();
});

function context(
  nodeType: string,
  config: Record<string, unknown>,
  overrides: Partial<ExecContext> = {},
): ExecContext {
  return {
    nodeType,
    config,
    runId: 'run',
    workflowId: 'flow',
    workspaceId: 'workspace',
    nodeId: 'node',
    attempt: 1,
    iteration: 0,
    settings: { timeoutSeconds: 1, maxRetries: 0, continueOnError: false },
    input: { number: 2 },
    trigger: {},
    safeMode: false,
    signal: new AbortController().signal,
    log: () => undefined,
    ...overrides,
  };
}

it('uses the mock LLM by default and returns its text and usage', async () => {
  await expect(executeNode(context('llm', { prompt: 'Hello' }))).resolves.toMatchObject({
    status: 'success',
    output: 'Mock response: Hello',
    usage: { inputTokens: 1, outputTokens: 3 },
  });
});

it('calls OpenAI with the worker credential and honors safe mode', async () => {
  const fetch = vi.fn().mockResolvedValue(
    Response.json({
      choices: [{ message: { role: 'assistant', content: 'Done' }, finish_reason: 'stop' }],
    }),
  );
  vi.stubGlobal('fetch', fetch);
  const node = context('llm', { provider: 'openai', model: 'chat-model', prompt: 'Hello' });
  await expect(executeNode(node, 'example-key')).resolves.toMatchObject({
    status: 'success',
    output: 'Done',
  });
  expect(fetch).toHaveBeenCalledExactlyOnceWith(
    expect.any(String),
    expect.objectContaining({
      headers: expect.objectContaining({ Authorization: 'Bearer example-key' }),
      signal: node.signal,
    }),
  );
  await expect(executeNode({ ...node, safeMode: true })).resolves.toMatchObject({
    status: 'success',
    output: 'Mock response: Hello',
  });
  expect(fetch).toHaveBeenCalledTimes(1);
});

it.each([true, false])('routes a %s condition and passes its input through', async (expression) => {
  await expect(executeNode(context('condition', { expression }))).resolves.toMatchObject({
    status: 'success',
    branch: String(expression),
    output: { number: 2 },
  });
});

it('rejects a non-boolean condition and forwards merge input', async () => {
  await expect(executeNode(context('condition', { expression: 'yes' }))).resolves.toMatchObject({
    status: 'error',
    error: { code: 'invalid-config' },
  });
  await expect(executeNode(context('merge', { mode: 'all' }))).resolves.toMatchObject({
    status: 'success',
    output: { number: 2 },
  });
});

function mockHttp(statusCode: number, body: string, address: string) {
  const connected = vi.fn();
  const send = vi.fn();
  dns.mockImplementation(((
    _host: string,
    _options: unknown,
    callback: (error: null, addresses: { address: string; family: number }[]) => void,
  ) => {
    callback(null, [{ address, family: 4 }]);
  }) as typeof lookup);
  http.mockImplementation(((
    _url: URL,
    options: RequestOptions,
    onResponse: (incoming: IncomingMessage) => void,
  ) => {
    const client = new EventEmitter() as ClientRequest;
    client.end = vi.fn((payload?: unknown) => {
      send(payload);
      options.lookup?.('example.com', {}, (error, address) => {
        if (error) {
          client.emit('error', error);
          return;
        }
        connected(address);
        const incoming = Readable.from([Buffer.from(body)]) as unknown as IncomingMessage;
        Object.assign(incoming, { statusCode, headers: { 'content-type': 'application/json' } });
        onResponse(incoming);
      });
      return client;
    }) as ClientRequest['end'];
    return client;
  }) as typeof httpsRequest);
  return { connected, send };
}

it('sends the configured HTTP method and body through the validated connector', async () => {
  const mock = mockHttp(200, '{"ok":true}', '8.8.8.8');
  const node = context('http', {
    method: 'POST',
    url: 'https://example.com/path',
    headers: '{"content-type":"application/json"}',
    body: '{}',
  });
  await expect(executeNode(node)).resolves.toMatchObject({
    status: 'success',
    output: { status: 200, body: { ok: true } },
  });
  expect(mock.connected).toHaveBeenCalledExactlyOnceWith('8.8.8.8');
  expect(mock.send).toHaveBeenCalledExactlyOnceWith('{}');
  expect(http.mock.calls[0]?.[1]).toMatchObject({
    method: 'POST',
    headers: { 'content-type': 'application/json', 'content-length': '2' },
    signal: node.signal,
  });
});

it('blocks private HTTP addresses and returns a safe-mode fixture without networking', async () => {
  const mock = mockHttp(200, '{}', '127.0.0.1');
  await expect(executeNode(context('http', { url: 'https://127.0.0.1' }))).resolves.toMatchObject({
    status: 'error',
    error: { code: 'invalid-config' },
  });
  await expect(
    executeNode(context('http', { url: 'https://example.com' }, { safeMode: true })),
  ).resolves.toMatchObject({ status: 'success', output: { status: 200, body: null } });
  expect(http).not.toHaveBeenCalled();
  await expect(executeNode(context('http', { url: 'https://example.com' }))).resolves.toMatchObject(
    { status: 'error', error: { code: 'invalid-config' } },
  );
  expect(mock.connected).not.toHaveBeenCalled();
});

it('classifies HTTP errors and stops on redirects', async () => {
  mockHttp(503, '{}', '8.8.8.8');
  const node = context('http', { url: 'https://example.com' });
  await expect(executeNode(node)).resolves.toMatchObject({
    status: 'error',
    error: { code: 'http-error', retryable: true },
  });
  mockHttp(302, '{}', '8.8.8.8');
  await expect(executeNode(node)).resolves.toMatchObject({
    status: 'error',
    error: { code: 'http-error', retryable: false },
  });
  expect(http).toHaveBeenCalledTimes(2);
});

it('runs JavaScript with JSON input and a bounded console in a separate runtime', async () => {
  const node = context('javascript', {
    code: `
    console.log('computed', input.number);
    return { result: input.number * 3, host: typeof process, network: typeof fetch, loader: typeof require };
  `,
  });
  await expect(executeNode(node)).resolves.toMatchObject({
    status: 'success',
    logs: ['computed 2'],
    output: { result: 6, host: 'undefined', network: 'undefined', loader: 'undefined' },
  });
});

it('rejects an invalid sandbox result and interrupts an endless calculation', async () => {
  await expect(
    executeNode(context('javascript', { code: 'return undefined;' })),
  ).resolves.toMatchObject({ status: 'error', error: { code: 'sandbox-error' } });
  await expect(
    executeNode(context('javascript', { code: 'while (true) {}' })),
  ).resolves.toMatchObject({ status: 'error', error: { code: 'timeout' } });
}, 10000);
