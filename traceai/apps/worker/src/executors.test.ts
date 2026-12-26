import { lookup, type LookupAddress, type LookupOptions } from 'node:dns';
import { EventEmitter } from 'node:events';
import type { ClientRequest, IncomingMessage, RequestOptions } from 'node:http';
import { request as httpsRequest } from 'node:https';
import { Readable } from 'node:stream';
import type { ExecContext } from '@traceai/engine';
import { MockProvider } from '@traceai/llm';
import * as nodes from '@traceai/nodes';
import * as telemetry from '@traceai/telemetry/spans';
import { afterEach, expect, it, vi } from 'vitest';
import { executeNode } from './executors';

vi.mock('node:dns', { spy: true });
vi.mock('node:https', { spy: true });

const http = vi.mocked(httpsRequest);
const dns = vi.mocked(lookup);

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllEnvs();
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
    idempotencyKey: 'run:node:0',
    settings: {
      timeoutSeconds: nodeType === 'javascript' ? 60 : 1,
      maxRetries: 0,
      continueOnError: false,
    },
    input: { number: 2 },
    trigger: {},
    safeMode: false,
    signal: new AbortController().signal,
    log: () => undefined,
    ...overrides,
  };
}

it('uses the mock LLM by default and returns its text and usage', async () => {
  vi.useFakeTimers();
  await expect(executeNode(context('llm', { prompt: 'Hello' }))).resolves.toMatchObject({
    status: 'success',
    output: 'Mock response: Hello',
    usage: { inputTokens: 1, outputTokens: 3 },
  });
  expect(vi.getTimerCount()).toBe(0);
});

it('rejects a side-effect node without an executor in safe mode', async () => {
  const definition = nodes.getNodeDefinition('condition');
  if (!definition) throw new Error('Expected the condition node definition.');
  vi.spyOn(nodes, 'getNodeDefinition').mockReturnValueOnce({ ...definition, sideEffect: true });
  const node = context('condition', { expression: true }, { safeMode: true });

  await expect(executeNode(node)).resolves.toMatchObject({
    status: 'error',
    error: { code: 'invalid-config', retryable: false },
  });
  await expect(executeNode(node)).resolves.toMatchObject({
    status: 'success',
    branch: 'true',
    output: node.input,
  });
});

function captureSpanAttributes() {
  const attributes = { setAttribute: vi.fn(), setAttributes: vi.fn() };
  const span = vi
    .spyOn(telemetry, 'withSpan')
    .mockImplementation((_name, _options, execute) =>
      execute(attributes as unknown as telemetry.Span),
    );
  return { span, ...attributes };
}

it('preserves the step key across mock provider retries', async () => {
  const chat = vi.spyOn(MockProvider.prototype, 'chat');
  const node = context('llm', { provider: 'mock', model: 'mock', prompt: 'Hello' });
  for (const attempt of [1, 2]) {
    await executeNode({ ...node, attempt });
  }
  expect(chat.mock.calls.map(([, options]) => options.idempotencyKey)).toEqual([
    node.idempotencyKey,
    node.idempotencyKey,
  ]);
});

it('records model, token counts, and finish reason for OpenAI and safe mode', async () => {
  vi.stubEnv('TRACE_CAPTURE_LLM_CONTENT', 'false');
  const { span, setAttribute, setAttributes } = captureSpanAttributes();
  const fetch = vi.fn().mockResolvedValue(
    Response.json({
      model: 'chat-model-version',
      choices: [{ message: { role: 'assistant', content: 'Done' }, finish_reason: 'length' }],
      usage: { prompt_tokens: 7, completion_tokens: 0 },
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
      signal: expect.any(AbortSignal),
    }),
  );
  await expect(executeNode({ ...node, safeMode: true })).resolves.toMatchObject({
    status: 'success',
    output: 'Mock response: Hello',
  });
  expect(fetch).toHaveBeenCalledTimes(1);
  expect(span).toHaveBeenNthCalledWith(1, 'gen_ai.chat', {
    kind: telemetry.SpanKind.CLIENT,
    attributes: {
      'gen_ai.operation.name': 'chat',
      'gen_ai.provider.name': 'openai',
      'gen_ai.request.model': 'chat-model',
    },
  }, expect.any(Function));
  expect(span).toHaveBeenNthCalledWith(2, 'gen_ai.chat', {
    kind: telemetry.SpanKind.CLIENT,
    attributes: {
      'gen_ai.operation.name': 'chat',
      'gen_ai.provider.name': 'mock',
      'gen_ai.request.model': 'chat-model',
    },
  }, expect.any(Function));
  expect(setAttribute.mock.calls).toEqual([
    ['gen_ai.response.model', 'chat-model-version'],
    ['gen_ai.response.finish_reasons', ['length']],
    ['gen_ai.response.model', 'chat-model'],
    ['gen_ai.response.finish_reasons', ['stop']],
  ]);
  expect(setAttributes.mock.calls).toEqual([
    [{ 'gen_ai.usage.input_tokens': 7, 'gen_ai.usage.output_tokens': 0 }],
    [{ 'gen_ai.usage.input_tokens': 1, 'gen_ai.usage.output_tokens': 3 }],
  ]);
});

it('records the resolved prompt and response on the LLM span when content capture is enabled', async () => {
  vi.stubEnv('TRACE_CAPTURE_LLM_CONTENT', 'true');
  const { setAttribute } = captureSpanAttributes();
  const node = context('llm', { provider: 'mock', model: 'mock-1', prompt: 'Classify ticket 42' });
  await expect(executeNode(node)).resolves.toMatchObject({ status: 'success', output: 'Mock response: Classify ticket 42' });
  expect(setAttribute).toHaveBeenCalledWith('gen_ai.input.messages', JSON.stringify([
    { role: 'user', parts: [{ type: 'text', content: 'Classify ticket 42' }] },
  ]));
  expect(setAttribute).toHaveBeenCalledWith('gen_ai.output.messages', JSON.stringify([
    { role: 'assistant', parts: [{ type: 'text', content: 'Mock response: Classify ticket 42' }] },
  ]));
});

it('omits missing and unknown response attributes while preserving the execution result', async () => {
  const { setAttribute, setAttributes } = captureSpanAttributes();
  vi.stubGlobal(
    'fetch',
    vi.fn().mockResolvedValue(
      Response.json({
        choices: [{ message: { role: 'assistant', content: 'Done' }, finish_reason: 'unrecognized' }],
      }),
    ),
  );

  const node = context('llm', { provider: 'openai', model: 'chat-model', prompt: 'Hello' });
  await expect(executeNode(node, 'example-key')).resolves.toMatchObject({
    status: 'success',
    output: 'Done',
    usage: { inputTokens: 0, outputTokens: 0 },
  });
  expect(setAttribute).not.toHaveBeenCalled();
  expect(setAttributes).not.toHaveBeenCalled();
});

it('does not look up a stored credential in safe mode or resolve a dynamic credential ID', async () => {
  const useCredential = vi.fn();
  const fetch = vi.fn();
  vi.stubGlobal('fetch', fetch);
  const config = {
    provider: 'openai',
    model: 'chat-model',
    prompt: 'Hello',
    credentialId: '00000000-0000-4000-8000-000000000001',
  };
  await expect(
    executeNode(context('llm', config, { safeMode: true, useCredential })),
  ).resolves.toMatchObject({ status: 'success', output: 'Mock response: Hello' });
  await expect(
    executeNode(context('llm', { ...config, credentialId: '{{ input.id }}' }, { useCredential })),
  ).resolves.toMatchObject({
    status: 'error',
    error: { code: 'invalid-config', retryable: false },
  });
  expect(useCredential).not.toHaveBeenCalled();
  expect(fetch).not.toHaveBeenCalled();
});

it('keeps credentials out of provider results, retry metadata, and span attributes', async () => {
  vi.stubEnv('TRACE_CAPTURE_LLM_CONTENT', 'true');
  const { span, setAttribute, setAttributes } = captureSpanAttributes();
  const key = 'test-secret-material';
  const fetch = vi
    .fn()
    .mockResolvedValueOnce(
      Response.json({
        model: key,
        choices: [{ message: { role: 'assistant', content: key }, finish_reason: 'stop' }],
      }),
    )
    .mockResolvedValueOnce(new Response(null, { status: 429, headers: { 'Retry-After': key } }));
  vi.stubGlobal('fetch', fetch);
  const node = context('llm', { provider: 'openai', model: 'chat-' + key, prompt: 'Hello ' + key });
  const reflected = await executeNode(node, key);
  const throttled = await executeNode(node, key);
  expect(reflected).toMatchObject({
    status: 'error',
    error: {
      code: 'provider-error',
      message: 'The provider response contained credential data.',
      retryable: false,
    },
  });
  expect(throttled).toMatchObject({
    status: 'error',
    error: { code: 'provider-error', retryable: true, details: { status: 429 } },
  });
  expect(JSON.stringify([reflected, throttled])).not.toContain(key);
  expect(JSON.stringify([span.mock.calls, setAttribute.mock.calls, setAttributes.mock.calls])).not.toContain(key);
  expect(setAttribute.mock.calls).toEqual([['gen_ai.response.finish_reasons', ['stop']]]);
  expect(setAttributes).toHaveBeenCalledWith({
    'error.type': 'provider-error',
    'error.message': 'The model provider request failed (HTTP 429).',
  });
});

it.each(['timeout', 'cancelled'] as const)(
  'aborts an in-flight LLM request on %s',
  async (code) => {
    vi.useFakeTimers();
    const controller = new AbortController();
    const abort = vi.fn();
    vi.stubGlobal(
      'fetch',
      vi.fn(
        (_url: string, { signal }: { signal: AbortSignal }) =>
          new Promise<Response>((_resolve, reject) => {
            signal.addEventListener(
              'abort',
              () => {
                abort(signal.reason);
                reject(signal.reason);
              },
              { once: true },
            );
          }),
      ),
    );
    const node = context(
      'llm',
      { provider: 'openai', model: 'chat-model', prompt: 'Hello' },
      {
        signal: controller.signal,
      },
    );
    const pending = executeNode(node, 'example-key');
    await vi.advanceTimersByTimeAsync(999);
    expect(abort).not.toHaveBeenCalled();
    if (code === 'cancelled') controller.abort();
    else await vi.advanceTimersByTimeAsync(1);

    await expect(pending).resolves.toMatchObject({
      status: 'error',
      error: { code, retryable: code === 'timeout' },
    });
    expect(abort).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({
        name: code === 'timeout' ? 'TimeoutError' : 'AbortError',
      }),
    );
    expect(vi.getTimerCount()).toBe(0);
  },
);

it.each([
  [401, false],
  [429, true],
  [503, true],
])('preserves OpenAI HTTP %i classification and response metadata', async (status, retryable) => {
  vi.stubGlobal(
    'fetch',
    vi.fn().mockResolvedValue(
      new Response(null, {
        status,
        headers: { 'Retry-After': '3' },
      }),
    ),
  );
  const node = context('llm', { provider: 'openai', model: 'chat-model', prompt: 'Hello' });
  await expect(executeNode(node, 'example-key')).resolves.toMatchObject({
    status: 'error',
    error: { code: 'provider-error', retryable, details: { status, retryAfter: '3' } },
  });
});

it.each([
  [new DOMException('Timed out', 'TimeoutError'), 'timeout', true],
  [new DOMException('Cancelled', 'AbortError'), 'cancelled', false],
] as const)('classifies an abort with reason %s', async (reason, code, retryable) => {
  const node = context('merge', { mode: 'all' }, { signal: AbortSignal.abort(reason) });
  await expect(executeNode(node)).resolves.toMatchObject({
    status: 'error',
    error: { code, retryable },
  });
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
    error: { code: 'invalid-config', retryable: false },
  });
  await expect(executeNode(context('merge', { mode: 'all' }))).resolves.toMatchObject({
    status: 'success',
    output: { number: 2 },
  });
});

it('returns a durable wake-up time for relative and absolute delays and clears its timer', async () => {
  vi.useFakeTimers();
  vi.setSystemTime(new Date('2026-12-02T12:00:00Z'));
  await expect(executeNode(context('delay', {}))).resolves.toMatchObject({
    status: 'waiting',
    resumeAt: new Date('2026-12-02T12:00:05Z'),
  });
  await expect(
    executeNode(context('delay', { seconds: 0, until: '2026-12-02T17:30:12+05:30' })),
  ).resolves.toMatchObject({ status: 'waiting', resumeAt: new Date('2026-12-02T12:00:12Z') });
  expect(vi.getTimerCount()).toBe(0);
});

it.each([{ seconds: 0 }, { until: '2026-12-02T11:00:00Z' }])(
  'passes input through immediately when no time remains (%o)',
  async (config) => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-12-02T12:00:00Z'));
    await expect(executeNode(context('delay', config))).resolves.toMatchObject({
      status: 'success',
      output: { number: 2 },
    });
  },
);

it.each([{ seconds: -1 }, { until: '2026-12-02T12:00:00' }, { until: '{{invalid}}' }])(
  'rejects invalid Delay configuration (%o)',
  async (config) => {
    await expect(executeNode(context('delay', config))).resolves.toMatchObject({
      status: 'error',
      error: { code: 'invalid-config', retryable: false },
    });
  },
);

function mockHttp(
  statusCode: number,
  body: string,
  addresses: string | LookupAddress[],
  retryAfter?: string,
  connector: { lookupOptions?: LookupOptions; location?: string } = {},
) {
  const connected = vi.fn();
  const send = vi.fn();
  const answers = typeof addresses === 'string' ? [{ address: addresses, family: 4 }] : addresses;
  dns.mockImplementation(((
    _host: string,
    _options: unknown,
    callback: (error: null, addresses: { address: string; family: number }[]) => void,
  ) => {
    callback(null, answers);
  }) as typeof lookup);
  http.mockImplementation(((
    url: URL,
    options: RequestOptions,
    onResponse: (incoming: IncomingMessage) => void,
  ) => {
    const client = new EventEmitter() as ClientRequest;
    client.end = vi.fn((payload?: unknown) => {
      send(payload);
      options.lookup?.(url.hostname, connector.lookupOptions ?? {}, (error, address) => {
        if (error) {
          client.emit('error', error);
          return;
        }
        connected(address);
        const incoming = Readable.from([Buffer.from(body)]) as unknown as IncomingMessage;
        Object.assign(incoming, {
          statusCode,
          headers: {
            'content-type': 'application/json',
            'retry-after': retryAfter,
            location: connector.location,
          },
        });
        onResponse(incoming);
      });
      return client;
    }) as ClientRequest['end'];
    return client;
  }) as typeof httpsRequest);
  return { connected, send };
}

it('sends the configured HTTP method and body through the validated connector', async () => {
  const span = vi.spyOn(telemetry, 'withSpan');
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
  expect(span).toHaveBeenCalledExactlyOnceWith('http.client', {
    kind: telemetry.SpanKind.CLIENT,
    attributes: { 'http.request.method': 'POST' },
  }, expect.any(Function));
  expect(http.mock.calls[0]?.[1]).toMatchObject({
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      'content-length': '2',
      'idempotency-key': 'run:node:0',
    },
    signal: expect.any(AbortSignal),
  });
});

it.each([
  { method: 'GET', expected: undefined },
  { method: 'PUT', expected: 'run:node:0' },
  {
    method: 'PATCH',
    idempotencyKey: 'custom',
    headers: '{"IDEMPOTENCY-KEY":"legacy"}',
    expected: 'custom',
  },
  { method: 'DELETE', headers: '{"IdEmPoTeNcY-KeY":"legacy"}', expected: 'legacy' },
  { method: 'GET', idempotencyKey: 'explicit', expected: 'explicit' },
])(
  'chooses the expected idempotency header for $method ($expected)',
  async ({ expected, ...config }) => {
    mockHttp(200, '{}', '8.8.8.8');
    await expect(
      executeNode(context('http', { url: 'https://example.com', ...config })),
    ).resolves.toMatchObject({ status: 'success' });
    const headers = (http.mock.calls[0]?.[1] as RequestOptions).headers;
    expect(headers).toEqual(expected === undefined ? {} : { 'idempotency-key': expected });
  },
);

it('rejects invalid explicit idempotency headers before sending requests', async () => {
  await expect(
    executeNode(
      context('http', {
        method: 'POST',
        url: 'https://example.com',
        idempotencyKey: 'invalid\nkey',
      }),
    ),
  ).resolves.toMatchObject({
    status: 'error',
    error: { code: 'invalid-config', retryable: false },
  });
  expect(http).not.toHaveBeenCalled();
});

it.each(['headers', 'body'] as const)(
  'aborts an HTTP response stalled at the %s',
  async (phase) => {
    vi.useFakeTimers();
    const abort = vi.fn();
    http.mockImplementationOnce(((
      _url: URL,
      options: RequestOptions,
      onResponse: (incoming: IncomingMessage) => void,
    ) => {
      const request = new EventEmitter() as ClientRequest;
      const stream = Object.assign(new Readable({ read() {} }), { statusCode: 200, headers: {} });
      options.signal?.addEventListener(
        'abort',
        () => {
          abort();
          const error = new Error('HTTP request aborted');
          if (phase === 'body') stream.destroy(error);
          else request.emit('error', error);
        },
        { once: true },
      );
      request.end = vi.fn(() => {
        if (phase === 'body') onResponse(stream as unknown as IncomingMessage);
        return request;
      });
      return request;
    }) as typeof httpsRequest);
    const pending = executeNode(context('http', { url: 'https://example.com' }));
    await vi.advanceTimersByTimeAsync(999);
    expect(abort).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);

    await expect(pending).resolves.toMatchObject({
      status: 'error',
      error: { code: 'timeout', retryable: true },
    });
    expect(abort).toHaveBeenCalledTimes(1);
  },
);

it('blocks private HTTP addresses and returns a safe-mode fixture without networking', async () => {
  const mock = mockHttp(200, '{}', '127.0.0.1');
  await expect(executeNode(context('http', { url: 'https://127.0.0.1' }))).resolves.toMatchObject({
    status: 'error',
    error: { code: 'invalid-config' },
  });
  await expect(
    executeNode(
      context('http', { method: 'POST', url: 'https://example.com' }, { safeMode: true }),
    ),
  ).resolves.toMatchObject({ status: 'success', output: { status: 200, body: null } });
  expect(http).not.toHaveBeenCalled();
  expect(dns).not.toHaveBeenCalled();
  await expect(executeNode(context('http', { url: 'https://example.com' }))).resolves.toMatchObject(
    { status: 'error', error: { code: 'invalid-config' } },
  );
  expect(mock.connected).not.toHaveBeenCalled();
});

it.each([
  '127.0.0.1',
  '10.1.2.3',
  '100.64.0.1',
  '169.254.1.1',
  '168.63.129.16',
  '198.18.0.1',
  '192.0.2.1',
  '[::1]',
  '[fd00::1]',
  '[fe80::1]',
  '[::ffff:192.0.2.1]',
  '[2001:db8::1]',
  '[3fff::1]',
])('rejects a restricted literal address before resolving or connecting (%s)', async (address) => {
  await expect(executeNode(context('http', { url: `https://${address}/` }))).resolves.toMatchObject(
    {
      status: 'error',
      error: { code: 'invalid-config', retryable: false },
    },
  );
  expect(dns).not.toHaveBeenCalled();
  expect(http).not.toHaveBeenCalled();
});

const publicAnswers = [
  { address: '8.8.8.8', family: 4 },
  { address: '2001:4860:4860::8888', family: 6 },
];

it('hands only checked addresses to the connector and preserves the URL hostname', async () => {
  const mock = mockHttp(200, '{}', publicAnswers, undefined, { lookupOptions: { all: true } });
  await expect(
    executeNode(context('http', { url: 'https://example.com/path' })),
  ).resolves.toMatchObject({
    status: 'success',
  });
  expect(dns).toHaveBeenCalledExactlyOnceWith('example.com', { all: true }, expect.any(Function));
  expect(mock.connected).toHaveBeenCalledExactlyOnceWith(publicAnswers);
  expect(http.mock.calls[0]?.[0]).toEqual(new URL('https://example.com/path'));
  expect(http.mock.calls[0]?.[1]).toMatchObject({ agent: false });
});

it('honors the connector address family after checking the DNS answers', async () => {
  const mock = mockHttp(200, '{}', publicAnswers, undefined, { lookupOptions: { family: 6 } });
  await expect(executeNode(context('http', { url: 'https://example.com' }))).resolves.toMatchObject(
    {
      status: 'success',
    },
  );
  expect(mock.connected).toHaveBeenCalledExactlyOnceWith('2001:4860:4860::8888');
});

it.each([
  {
    name: 'mixed public and private answers',
    answers: [...publicAnswers, { address: 'fd00::1', family: 6 }],
    lookupOptions: { all: true, family: 4 },
  },
  { name: 'an incorrect address family', answers: [{ address: '8.8.8.8', family: 6 }] },
  { name: 'a scoped address', answers: [{ address: '2001:4860:4860::8888%test', family: 6 }] },
  { name: 'no answer', answers: [] },
])('rejects $name before the connector opens a socket', async ({ answers, lookupOptions }) => {
  const mock = mockHttp(200, '{}', answers, undefined, { lookupOptions });
  await expect(executeNode(context('http', { url: 'https://example.com' }))).resolves.toMatchObject(
    {
      status: 'error',
      error: { code: 'invalid-config', retryable: false },
    },
  );
  expect(mock.connected).not.toHaveBeenCalled();
});

it('rejects redirects without resolving or requesting the redirect destination', async () => {
  const mock = mockHttp(302, '{}', publicAnswers, undefined, {
    location: 'https://example.net/next',
  });
  await expect(executeNode(context('http', { url: 'https://example.com' }))).resolves.toMatchObject(
    {
      status: 'error',
      error: { code: 'http-error', retryable: false, details: { status: 302 } },
    },
  );
  expect(dns).toHaveBeenCalledExactlyOnceWith('example.com', { all: true }, expect.any(Function));
  expect(http).toHaveBeenCalledOnce();
  expect(mock.connected).toHaveBeenCalledOnce();
});

it.each([
  { url: 'https://user:password@example.com' },
  { headers: '{"Host":"example.net"}' },
  { headers: '{"Connection":"upgrade"}' },
  { headers: '{"Proxy-Authorization":"example"}' },
])('rejects URL credentials and caller-controlled connection headers (%o)', async (config) => {
  await expect(
    executeNode(context('http', { url: 'https://example.com', ...config })),
  ).resolves.toMatchObject({
    status: 'error',
    error: { code: 'invalid-config', retryable: false },
  });
  expect(dns).not.toHaveBeenCalled();
  expect(http).not.toHaveBeenCalled();
});

it.each([
  [302, false],
  [400, false],
  [401, false],
  [403, false],
  [408, true],
  [425, true],
  [429, true],
  [503, true],
])('classifies HTTP %i and preserves Retry-After', async (status, retryable) => {
  const { setAttributes } = captureSpanAttributes();
  mockHttp(status, '{}', '8.8.8.8', '2');
  const node = context('http', { url: 'https://example.com' });
  await expect(executeNode(node)).resolves.toMatchObject({
    status: 'error',
    error: { code: 'http-error', retryable, details: { status, retryAfter: '2' } },
  });
  expect(setAttributes).toHaveBeenCalledWith({
    'error.type': 'http-error',
    'error.message': `HTTP request failed (HTTP ${status}).`,
  });
  expect(http).toHaveBeenCalledTimes(1);
});

it.each([
  ['socket reset', { code: 'ECONNRESET' }, true],
  ['temporary DNS failure', { code: 'EAI_AGAIN' }, true],
  ['socket timeout', { code: 'ETIMEDOUT' }, true],
  ['missing host', { code: 'ENOTFOUND' }, false],
  ['expired certificate', { code: 'CERT_HAS_EXPIRED' }, false],
  ['unknown error', new Error('Connection failed'), false],
  ['multiple attempts', new AggregateError([{ code: 'ENETUNREACH' }, { code: 'ETIMEDOUT' }]), true],
] as const)('classifies HTTP connection failure %s', async (_label, error, retryable) => {
  http.mockImplementationOnce(() => {
    const request = new EventEmitter() as ClientRequest;
    request.end = vi.fn(() => {
      request.emit('error', error);
      return request;
    });
    return request;
  });
  await expect(executeNode(context('http', { url: 'https://example.com' }))).resolves.toMatchObject(
    {
      status: 'error',
      error: { code: 'http-error', retryable },
    },
  );
});

it('treats malformed HTTP response JSON as non-retryable', async () => {
  const { setAttributes } = captureSpanAttributes();
  mockHttp(200, 'not JSON', '8.8.8.8');
  await expect(executeNode(context('http', { url: 'https://example.com' }))).resolves.toMatchObject(
    {
      status: 'error',
      error: { code: 'http-error', retryable: false, details: { reason: 'invalid-json' } },
    },
  );
  expect(setAttributes).toHaveBeenCalledWith({
    'error.type': 'http-error',
    'error.message': 'The HTTP response contains invalid JSON.',
  });
});

it('preserves invalid OpenAI JSON as a non-retryable failure with a safe trace message', async () => {
  const { setAttributes } = captureSpanAttributes();
  vi.stubGlobal('fetch', vi.fn().mockResolvedValue(new Response('unparseable response text')));
  await expect(executeNode(context('llm', { provider: 'openai', prompt: 'Classify' }), 'test-key'))
    .resolves.toMatchObject({
      status: 'error',
      error: { code: 'provider-error', retryable: false, details: { reason: 'invalid-json' } },
    });
  expect(setAttributes).toHaveBeenCalledWith({
    'error.type': 'provider-error',
    'error.message': 'The model provider returned invalid JSON.',
  });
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

it('discards a JavaScript result that crosses the deadline before the timer can run', async () => {
  let now = 0;
  vi.spyOn(performance, 'now').mockImplementation(() => now);
  const node = context(
    'javascript',
    { code: "console.log('done'); return 42;" },
    {
      log: () => {
        now = 60_001;
      },
    },
  );
  const result = await executeNode(node);
  expect(result).toMatchObject({ status: 'error', error: { code: 'timeout', retryable: true } });
  expect(result).not.toHaveProperty('output');
});

it('rejects an invalid sandbox result and interrupts an endless calculation', async () => {
  await expect(
    executeNode(context('javascript', { code: 'return undefined;' })),
  ).resolves.toMatchObject({ status: 'error', error: { code: 'sandbox-error', retryable: false } });
  await expect(
    executeNode(
      context(
        'javascript',
        { code: 'while (true) {}' },
        {
          settings: { timeoutSeconds: 1, maxRetries: 0, continueOnError: false },
        },
      ),
    ),
  ).resolves.toMatchObject({ status: 'error', error: { code: 'timeout', retryable: true } });
}, 10000);

it('cancels a running JavaScript calculation from the worker event loop', async () => {
  const controller = new AbortController();
  const node = context(
    'javascript',
    { code: 'while (true) {}' },
    {
      signal: controller.signal,
    },
  );
  const execution = executeNode(node);
  await new Promise<void>((resolve) => setTimeout(resolve, 150));
  controller.abort();
  await expect(execution).resolves.toMatchObject({
    status: 'error',
    error: { code: 'cancelled', retryable: false },
  });
});

it('enforces the sandbox evaluation timeout with a longer node budget', async () => {
  const node = context('javascript', { code: 'while (true) {}' });
  await expect(executeNode(node)).resolves.toMatchObject({
    status: 'error',
    error: {
      code: 'timeout',
      message: 'JavaScript exceeded its five-second evaluation limit.',
      retryable: true,
    },
  });
}, 15_000);

it('keeps the worker usable after the sandbox rejects an over-budget allocation', async () => {
  const node = context('javascript', {
    code: 'return new Uint8Array(256 * 1024 * 1024).byteLength;',
  });
  await expect(executeNode(node)).resolves.toMatchObject({
    status: 'error',
    error: { code: 'sandbox-error', retryable: false },
  });
  await expect(executeNode(context('javascript', { code: 'return true;' }))).resolves.toMatchObject(
    {
      status: 'success',
      output: true,
    },
  );
});

it('rejects asynchronous output and caps console lines and arguments', async () => {
  await expect(
    executeNode(context('javascript', { code: 'return Promise.resolve(1);' })),
  ).resolves.toMatchObject({ status: 'error', error: { code: 'sandbox-error' } });
  const result = await executeNode(
    context('javascript', {
      code: `
      const line = 'x'.repeat(1000);
      const values = Array(12).fill(line);
      for (let index = 0; index < 25; index++) console.log(...values);
      return null;
    `,
    }),
  );
  expect(result).toMatchObject({ status: 'success', output: null });
  expect(result.logs).toEqual(Array(20).fill(Array(8).fill('x'.repeat(200)).join(' ')));
});

it('enforces input, code, and output size limits in bytes', async () => {
  const oversized = 'é'.repeat(1024 * 512);
  for (const node of [
    context('javascript', { code: 'return input;' }, { input: oversized }),
    context('javascript', { code: 'return 1; //' + oversized }),
    context('javascript', { code: "return 'é'.repeat(1024 * 512);" }),
  ]) {
    await expect(executeNode(node)).resolves.toMatchObject({
      status: 'error',
      error: { code: 'sandbox-error', message: expect.stringContaining('exceeds 1 MiB') },
    });
  }
});
