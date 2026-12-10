import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { OpenAIProvider, OpenAIProviderError, type ChatRequest } from './index';

const request: ChatRequest = {
  model: 'test-model',
  messages: [{ role: 'user', content: 'Summarize this.' }],
};
const completion = {
  model: 'test-model-version',
  choices: [{ message: { role: 'assistant', content: 'Summary.' }, finish_reason: 'stop' }],
  usage: { prompt_tokens: 8, completion_tokens: 3, total_tokens: 11 },
};
const provider = new OpenAIProvider();
const fetchMock = vi.fn<typeof fetch>();

beforeEach(() => {
  fetchMock.mockReset();
  vi.stubGlobal('fetch', fetchMock);
});

afterEach(() => vi.unstubAllGlobals());

function options(signal = new AbortController().signal) {
  return { signal, apiKey: 'test-key' };
}

it('sends an authenticated request and normalizes the first completion', async () => {
  fetchMock.mockResolvedValue(Response.json(completion));
  const chatOptions = options();
  const response = await provider.chat({ ...request, temperature: 0, maxTokens: 64 }, chatOptions);

  expect(provider.id).toBe('openai');
  expect(fetchMock).toHaveBeenCalledExactlyOnceWith(
    'https://api.openai.com/v1/chat/completions',
    expect.objectContaining({
      method: 'POST',
      headers: { Authorization: 'Bearer test-key', 'Content-Type': 'application/json' },
      signal: chatOptions.signal,
    }),
  );
  expect(JSON.parse(String(fetchMock.mock.calls[0]?.[1]?.body))).toEqual({
    ...request,
    temperature: 0,
    max_completion_tokens: 64,
    store: false,
  });
  expect(response).toMatchObject({
    content: 'Summary.',
    model: 'test-model-version',
    finishReason: 'stop',
    usage: { inputTokens: 8, outputTokens: 3 },
    usageReported: true,
    raw: completion,
  });
});

it('maps tool definitions, tool history, and structured output', async () => {
  const call = { id: 'call_1', name: 'lookup', arguments: '{"id":1}' };
  const functionCall = {
    id: call.id,
    type: 'function',
    function: { name: call.name, arguments: call.arguments },
  };
  const schema = { type: 'object', properties: {}, additionalProperties: false };
  const tool = { name: 'lookup', description: 'Look up an item.', parameters: schema };
  fetchMock.mockResolvedValue(
    Response.json({
      ...completion,
      choices: [
        {
          message: { role: 'assistant', content: null, tool_calls: [functionCall] },
          finish_reason: 'tool_calls',
        },
      ],
    }),
  );

  const response = await provider.chat(
    {
      ...request,
      messages: [
        ...request.messages,
        { role: 'assistant', content: '', toolCalls: [call] },
        { role: 'tool', toolCallId: call.id, content: '{}' },
      ],
      tools: [tool],
      responseFormat: { type: 'json_schema', name: 'answer', schema },
    },
    options(),
  );

  expect(JSON.parse(String(fetchMock.mock.calls[0]?.[1]?.body))).toMatchObject({
    messages: [
      ...request.messages,
      { role: 'assistant', content: '', tool_calls: [functionCall] },
      { role: 'tool', tool_call_id: call.id, content: '{}' },
    ],
    tools: [{ type: 'function', function: tool }],
    response_format: { type: 'json_schema', json_schema: { name: 'answer', schema, strict: true } },
  });
  expect(response).toMatchObject({ content: '', toolCalls: [call], finishReason: 'tool_calls' });
});

it('adds the JSON instruction when JSON mode is selected', async () => {
  fetchMock.mockResolvedValue(Response.json(completion));
  await provider.chat({ ...request, responseFormat: { type: 'json' } }, options());

  expect(JSON.parse(String(fetchMock.mock.calls[0]?.[1]?.body))).toMatchObject({
    messages: [{ role: 'system', content: 'Respond with a JSON object.' }, ...request.messages],
    response_format: { type: 'json_object' },
  });
});

it('preserves refusal text and supplies defaults for omitted usage and unfamiliar reasons', async () => {
  fetchMock.mockResolvedValue(
    Response.json({
      choices: [
        {
          message: { role: 'assistant', content: null, refusal: 'Cannot provide that response.' },
          finish_reason: 'other',
        },
      ],
    }),
  );

  await expect(provider.chat(request, options())).resolves.toMatchObject({
    content: 'Cannot provide that response.',
    usage: { inputTokens: 0, outputTokens: 0 },
    usageReported: false,
    finishReason: 'unknown',
  });
});

it('requires a per-call key before making a request', async () => {
  const signal = new AbortController().signal;
  await expect(provider.chat(request, { signal })).rejects.toMatchObject({ retryable: false });
  await expect(provider.chat(request, { signal, apiKey: 'invalid\nkey' })).rejects.toBeInstanceOf(
    OpenAIProviderError,
  );
  expect(fetchMock).not.toHaveBeenCalled();
});

it.each([
  [400, false],
  [401, false],
  [408, true],
  [425, true],
  [429, true],
  [503, true],
])('classifies HTTP %i and retains Retry-After', async (status, retryable) => {
  fetchMock.mockResolvedValue(
    new Response('upstream error details', {
      status,
      headers: { 'Retry-After': '2' },
    }),
  );

  await expect(provider.chat(request, options())).rejects.toMatchObject({
    message: `OpenAI request failed (HTTP ${status}).`,
    status,
    retryable,
    retryAfter: '2',
  });
});

it('reports a transport failure as retryable', async () => {
  fetchMock.mockRejectedValue(new TypeError('socket error'));
  await expect(provider.chat(request, options())).rejects.toMatchObject({
    name: 'OpenAIProviderError',
    retryable: true,
  });
});

it('reports an interrupted response body as retryable', async () => {
  const body = new ReadableStream({
    start(controller) {
      controller.error(new TypeError('connection lost while receiving the response'));
    },
  });
  fetchMock.mockResolvedValue(new Response(body));
  await expect(provider.chat(request, options())).rejects.toMatchObject({
    name: 'OpenAIProviderError',
    retryable: true,
  });
});

it('rejects unreadable JSON and malformed completion payloads', async () => {
  fetchMock
    .mockResolvedValueOnce(new Response('not JSON'))
    .mockResolvedValueOnce(Response.json({ choices: [] }))
    .mockResolvedValueOnce(
      Response.json({ ...completion, usage: { prompt_tokens: -1, completion_tokens: 0 } }),
    );

  for (let attempt = 0; attempt < 3; attempt++) {
    await expect(provider.chat(request, options())).rejects.toMatchObject({
      name: 'OpenAIProviderError',
      retryable: false,
    });
  }
});

it('preserves cancellation before and during the request', async () => {
  const reason = new Error('Cancelled');
  await expect(provider.chat(request, options(AbortSignal.abort(reason)))).rejects.toBe(reason);
  expect(fetchMock).not.toHaveBeenCalled();

  const controller = new AbortController();
  fetchMock.mockImplementation(
    (_url, init) =>
      new Promise((_resolve, reject) => {
        init?.signal?.addEventListener('abort', () => reject(new Error('fetch aborted')), {
          once: true,
        });
      }),
  );
  const pending = provider.chat(request, options(controller.signal));
  const cancelled = expect(pending).rejects.toBe(reason);
  controller.abort(reason);
  await cancelled;
});
