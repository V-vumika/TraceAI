import { setTimeout as delay } from 'node:timers/promises';
import type { ChatChunk, ChatOptions, ChatRequest, ChatResponse, LLMProvider } from './index';

export type MockProviderOptions = {
  latencyMs?: number;
  errorRate?: number;
};

export class MockProviderError extends Error {
  readonly retryable = true;

  constructor() {
    super('Simulated LLM provider failure');
    this.name = 'MockProviderError';
  }
}

export class MockProvider implements LLMProvider {
  readonly id = 'mock';
  private readonly latencyMs: number;
  private readonly errorRate: number;

  constructor({ latencyMs = 0, errorRate = 0 }: MockProviderOptions = {}) {
    if (!Number.isInteger(latencyMs) || latencyMs < 0 || latencyMs > 2_147_483_647) {
      throw new RangeError('latencyMs must be an integer from 0 to 2147483647');
    }
    if (!Number.isFinite(errorRate) || errorRate < 0 || errorRate > 1) {
      throw new RangeError('errorRate must be a number from 0 to 1');
    }
    this.latencyMs = latencyMs;
    this.errorRate = errorRate;
  }

  async chat(request: ChatRequest, { signal }: ChatOptions): Promise<ChatResponse> {
    signal.throwIfAborted();
    const { maxTokens } = request;
    if (maxTokens !== undefined && (!Number.isInteger(maxTokens) || maxTokens < 1)) {
      throw new RangeError('maxTokens must be a positive integer');
    }

    if (this.latencyMs > 0) await delay(this.latencyMs, undefined, { signal });
    signal.throwIfAborted();
    if (this.errorRate > 0 && Math.random() < this.errorRate) throw new MockProviderError();

    let lastUserMessage = '';
    let inputTokens = 0;
    for (const message of request.messages) {
      inputTokens += message.content.match(/\S+/g)?.length ?? 0;
      if (message.role === 'user') lastUserMessage = message.content;
    }

    const text = lastUserMessage ? `Mock response: ${lastUserMessage}` : 'Mock response';
    const format = request.responseFormat?.type;
    const generated =
      format === 'json' || format === 'json_schema' ? JSON.stringify({ text }) : text;
    const words = generated.match(/\S+/g) ?? [];
    const outputTokens = Math.min(maxTokens ?? words.length, words.length);
    const truncated = outputTokens < words.length;
    return {
      content: truncated ? words.slice(0, outputTokens).join(' ') : generated,
      model: request.model,
      usage: { inputTokens, outputTokens },
      usageReported: true,
      finishReason: truncated ? 'length' : 'stop',
      raw: { model: request.model },
    };
  }

  async *stream(request: ChatRequest, options: ChatOptions): AsyncIterable<ChatChunk> {
    const { content, finishReason, usage } = await this.chat(request, options);
    options.signal.throwIfAborted();
    yield { type: 'text', delta: content };
    options.signal.throwIfAborted();
    yield { type: 'finish', finishReason, usage };
  }
}
