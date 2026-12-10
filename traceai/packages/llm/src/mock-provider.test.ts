import { setTimeout as delay } from 'node:timers/promises';
import { afterEach, expect, it, vi } from 'vitest';
import { MockProvider, MockProviderError, type ChatChunk, type ChatRequest } from './index';

vi.mock('node:timers/promises', { spy: true });

const request: ChatRequest = {
  model: 'mock-1',
  messages: [
    { role: 'system', content: 'Use plain text' },
    { role: 'user', content: 'Earlier message' },
    { role: 'user', content: 'Latest message' },
  ],
};

afterEach(() => {
  vi.restoreAllMocks();
  vi.clearAllMocks();
});

it('returns the same response and approximate usage for the same request', async () => {
  const provider = new MockProvider();
  const options = { signal: new AbortController().signal };
  const response = await provider.chat(request, options);

  expect(provider.id).toBe('mock');
  expect(response).toEqual({
    content: 'Mock response: Latest message',
    model: 'mock-1',
    usage: { inputTokens: 7, outputTokens: 4 },
    usageReported: true,
    finishReason: 'stop',
    raw: { model: 'mock-1' },
  });
  await expect(provider.chat(request, options)).resolves.toEqual(response);
  expect(delay).not.toHaveBeenCalled();
});

it('applies the configured latency before deciding whether the call fails', async () => {
  const random = vi.spyOn(Math, 'random').mockReturnValue(0.1);
  const provider = new MockProvider({ latencyMs: 10, errorRate: 0.5 });
  const signal = new AbortController().signal;
  const call = provider.chat(request, { signal });

  expect(delay).toHaveBeenCalledExactlyOnceWith(10, undefined, { signal });
  expect(random).not.toHaveBeenCalled();
  await expect(call).rejects.toMatchObject({ name: 'MockProviderError', retryable: true });
  expect(random).toHaveBeenCalledTimes(1);
});

it('samples the configured failure probability once per call', async () => {
  const random = vi.spyOn(Math, 'random').mockReturnValueOnce(0.49).mockReturnValueOnce(0.5);
  const provider = new MockProvider({ errorRate: 0.5 });
  const options = { signal: new AbortController().signal };

  await expect(provider.chat(request, options)).rejects.toBeInstanceOf(MockProviderError);
  await expect(provider.chat(request, options)).resolves.toMatchObject({ finishReason: 'stop' });
  expect(random).toHaveBeenCalledTimes(2);
});

it('uses the same failure settings when streaming', async () => {
  const provider = new MockProvider({ errorRate: 1 });
  const options = { signal: new AbortController().signal };
  const stream = provider.stream(request, options)[Symbol.asyncIterator]();
  await expect(stream.next()).rejects.toBeInstanceOf(MockProviderError);
});

it('cancels a delayed call and avoids starting a timer for a cancelled request', async () => {
  const provider = new MockProvider({ latencyMs: 10_000, errorRate: 1 });
  await expect(provider.chat(request, { signal: AbortSignal.abort() })).rejects.toMatchObject({
    name: 'AbortError',
  });
  expect(delay).not.toHaveBeenCalled();

  const controller = new AbortController();
  const call = provider.chat(request, { signal: controller.signal });
  const cancelled = expect(call).rejects.toMatchObject({ name: 'AbortError' });
  controller.abort();
  await cancelled;
});

it('streams the same text, finish reason, and usage as chat', async () => {
  const provider = new MockProvider();
  const options = { signal: new AbortController().signal };
  const limited = { ...request, maxTokens: 3 };
  const response = await provider.chat(limited, options);
  expect(response).toMatchObject({
    content: 'Mock response: Latest',
    usage: { outputTokens: 3 },
    finishReason: 'length',
  });

  const chunks: ChatChunk[] = [];
  for await (const chunk of provider.stream(limited, options)) chunks.push(chunk);
  expect(chunks).toEqual([
    { type: 'text', delta: response.content },
    { type: 'finish', finishReason: response.finishReason, usage: response.usage },
  ]);
});

it('stops streaming if cancelled after a text chunk', async () => {
  const controller = new AbortController();
  const stream = new MockProvider()
    .stream(request, { signal: controller.signal })
    [Symbol.asyncIterator]();
  await expect(stream.next()).resolves.toMatchObject({ value: { type: 'text' }, done: false });
  controller.abort();
  await expect(stream.next()).rejects.toMatchObject({ name: 'AbortError' });
});

it.each([
  { type: 'json' },
  { type: 'json_schema', name: 'fixture', schema: { type: 'object' } },
] as const)('returns a JSON fixture for $type', async (responseFormat) => {
  const response = await new MockProvider().chat(
    { ...request, messages: [], responseFormat },
    { signal: new AbortController().signal },
  );
  expect(JSON.parse(response.content)).toEqual({ text: 'Mock response' });
});

it('rejects an invalid output limit', async () => {
  await expect(
    new MockProvider().chat({ ...request, maxTokens: 0 }, { signal: new AbortController().signal }),
  ).rejects.toThrow(RangeError);
});

it.each([
  { latencyMs: -1 },
  { latencyMs: 1.5 },
  { latencyMs: 2_147_483_648 },
  { errorRate: -0.1 },
  { errorRate: 1.1 },
  { errorRate: NaN },
])('rejects invalid settings %j', (options) => {
  expect(() => new MockProvider(options)).toThrow(RangeError);
});
