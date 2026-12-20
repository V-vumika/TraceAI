import type { LLMProvider } from '@traceai/llm';
import { expect, it, vi } from 'vitest';
import { createEvalJudge } from './eval-judge';

const signal = new AbortController().signal;
const config = { model: 'test-judge', rubric: 'Grade the accuracy of the output.', passThreshold: 0.7 };
const item = { input: 'Question', output: 'Answer', expectedOutput: 'Reference' };
const apiKey = 'fake-judge-key';

function provider(content: string, finishReason: 'stop' | 'length' = 'stop') {
  return { chat: vi.fn<LLMProvider['chat']>().mockResolvedValue({
    content, finishReason, usage: { inputTokens: 5, outputTokens: 2 }, usageReported: true, raw: {},
  }) };
}

it('requests a structured grade and preserves fractional scores and the reason', async () => {
  const client = provider('{"score":0.72,"reason":" Accurate and complete. "}');
  const grade = createEvalJudge(client, apiKey);
  expect(await grade(config, item, signal)).toEqual({ scorer: 'llm_judge', score: 0.72, passed: true, reasoning: 'Accurate and complete.' });
  expect(client.chat).toHaveBeenCalledWith(expect.objectContaining({
    model: 'test-judge', responseFormat: expect.objectContaining({ type: 'json_schema' }),
    messages: [expect.objectContaining({ role: 'system' }), { role: 'user', content: JSON.stringify({ rubric: config.rubric, ...item }) }],
  }), { apiKey, signal });
  expect((await grade({ ...config, passThreshold: 0.8 }, item, signal)).passed).toBe(false);
});

it.each([
  'not JSON', '{"score":-0.1,"reason":"Below range"}', '{"score":1.1,"reason":"Above range"}',
  '{"score":"0.7","reason":"A string score"}', '{"score":1,"reason":""}', `{"score":1,"reason":"${apiKey}"}`,
])('stores a failed check for invalid judge responses', async (response) => {
  const grade = createEvalJudge(provider(response), apiKey);
  const result = await grade({ ...config, passThreshold: 0 }, item, signal);
  expect(result).toMatchObject({ score: 0, passed: false });
  expect(result.reasoning).not.toContain(apiKey);
});

it('fails incomplete responses, timeouts, and provider errors without saving raw details', async () => {
  const response = '{"score":1,"reason":"Looks valid."}';
  const client = provider(response, 'length');
  const grade = createEvalJudge(client, apiKey);
  expect((await grade(config, item, signal)).reasoning).toContain('finish');
  client.chat.mockRejectedValueOnce(new Error(`Unexpected response with ${apiKey}`));
  expect((await grade(config, item, signal)).reasoning).toBe('The judge provider request failed.');
  await expect(grade(config, item, AbortSignal.abort())).resolves.toMatchObject({ passed: false, reasoning: expect.stringContaining('cancelled') });
  expect(client.chat).toHaveBeenCalledTimes(2);
});

it('skips calls when the key is missing or evidence exceeds the size limit', async () => {
  const client = provider('{"score":1,"reason":"OK"}');
  expect((await createEvalJudge(client)(config, item, signal)).reasoning).toContain('API key');
  const grade = createEvalJudge(client, apiKey);
  expect((await grade(config, { ...item, output: 'x'.repeat(32_769) }, signal)).reasoning).toContain('32 KiB');
  expect(client.chat).not.toHaveBeenCalled();
});
