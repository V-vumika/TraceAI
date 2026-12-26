export type LLMProviderId = 'openai' | 'anthropic' | 'gemini' | 'ollama' | 'mock';

export type ChatToolCall = {
  id: string;
  name: string;
  // JSON text. The caller can validate the arguments before running the tool.
  arguments: string;
};

export type ChatMessage =
  | { role: 'system' | 'user'; content: string }
  | { role: 'assistant'; content: string; toolCalls?: readonly ChatToolCall[] }
  | { role: 'tool'; toolCallId: string; content: string };

export type ChatTool = {
  name: string;
  description?: string;
  parameters: Record<string, unknown>;
};

export type ChatRequest = {
  model: string;
  messages: readonly ChatMessage[];
  temperature?: number;
  maxTokens?: number;
  tools?: readonly ChatTool[];
  responseFormat?:
    | { type: 'text' }
    | { type: 'json' }
    | { type: 'json_schema'; name: string; schema: Record<string, unknown> };
};

export type ChatOptions = {
  signal: AbortSignal;
  apiKey?: string;
  idempotencyKey?: string;
};

export type ChatUsage = { inputTokens: number; outputTokens: number };
export type ChatFinishReason = 'stop' | 'length' | 'tool_calls' | 'content_filter' | 'unknown';

export type ChatResponse = {
  // Use an empty string for a response that only calls tools.
  content: string;
  toolCalls?: readonly ChatToolCall[];
  model?: string;
  usage: ChatUsage;
  // Execution keeps zero counts as a fallback when the provider omits usage.
  usageReported: boolean;
  finishReason: ChatFinishReason;
  raw: unknown;
};

export type ChatChunk =
  | { type: 'text'; delta: string }
  // Use the index to group fragments for each tool call in a response.
  | { type: 'tool_call'; index: number; id?: string; name?: string; argumentsDelta?: string }
  | { type: 'finish'; finishReason: ChatFinishReason; usage?: ChatUsage };

export interface LLMProvider {
  readonly id: LLMProviderId;
  chat(request: ChatRequest, options: ChatOptions): Promise<ChatResponse>;
  stream?(request: ChatRequest, options: ChatOptions): AsyncIterable<ChatChunk>;
}

export { MockProvider, MockProviderError, type MockProviderOptions } from './mock-provider';
export { OpenAIProvider, OpenAIProviderError } from './openai-provider';
