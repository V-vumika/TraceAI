import type {
  ChatFinishReason,
  ChatMessage,
  ChatOptions,
  ChatRequest,
  ChatResponse,
  ChatToolCall,
  ChatUsage,
  LLMProvider,
} from './index';

type ErrorOptions = {
  status?: number;
  retryable?: boolean;
  retryAfter?: string;
  reason?: 'invalid-json';
};

export class OpenAIProviderError extends Error {
  readonly status?: number;
  readonly retryable: boolean;
  readonly retryAfter?: string;
  readonly reason?: 'invalid-json';

  constructor(message: string, { status, retryable = false, retryAfter, reason }: ErrorOptions = {}) {
    super(message);
    this.name = 'OpenAIProviderError';
    this.status = status;
    this.retryable = retryable;
    this.retryAfter = retryAfter;
    this.reason = reason;
  }
}

export class OpenAIProvider implements LLMProvider {
  readonly id = 'openai';

  async chat(request: ChatRequest, { signal, apiKey }: ChatOptions): Promise<ChatResponse> {
    signal.throwIfAborted();
    const key = apiKey?.trim();
    if (!key || /\s/.test(key))
      throw new OpenAIProviderError('A valid OpenAI API key is required.');

    const body = JSON.stringify(toOpenAIRequest(request));
    let response: Response;
    try {
      response = await fetch('https://api.openai.com/v1/chat/completions', {
        method: 'POST',
        headers: { Authorization: `Bearer ${key}`, 'Content-Type': 'application/json' },
        body,
        signal,
        redirect: 'error',
      });
    } catch {
      signal.throwIfAborted();
      throw new OpenAIProviderError('Could not reach the OpenAI API.', { retryable: true });
    }

    if (!response.ok) {
      await response.body?.cancel().catch(() => undefined);
      signal.throwIfAborted();
      const { status } = response;
      throw new OpenAIProviderError(`OpenAI request failed (HTTP ${status}).`, {
        status,
        retryable: status === 408 || status === 425 || status === 429 || status >= 500,
        retryAfter: response.headers.get('retry-after') ?? undefined,
      });
    }

    let raw: unknown;
    try {
      raw = await response.json();
    } catch (error) {
      signal.throwIfAborted();
      if (error instanceof SyntaxError) {
        throw new OpenAIProviderError('OpenAI returned invalid JSON.', { reason: 'invalid-json' });
      }
      throw new OpenAIProviderError('OpenAI returned an unreadable response.', { retryable: true });
    }
    signal.throwIfAborted();
    return readResponse(raw);
  }
}

function toOpenAIRequest(request: ChatRequest) {
  const messages = request.messages.map(toOpenAIMessage);
  const format = request.responseFormat;
  if (format?.type === 'json') {
    messages.unshift({ role: 'system', content: 'Respond with a JSON object.' });
  }

  return {
    model: request.model,
    messages,
    temperature: request.temperature,
    max_completion_tokens: request.maxTokens,
    tools: request.tools?.map(({ name, description, parameters }) => ({
      type: 'function',
      function: { name, description, parameters },
    })),
    response_format:
      format?.type === 'json_schema'
        ? {
            type: 'json_schema',
            json_schema: { name: format.name, schema: format.schema, strict: true },
          }
        : format?.type === 'json'
          ? { type: 'json_object' }
          : undefined,
    store: false,
  };
}

function toOpenAIMessage(message: ChatMessage) {
  const { role, content } = message;
  if (role === 'tool') return { role, content, tool_call_id: message.toolCallId };
  if (role === 'assistant') {
    return {
      role,
      content,
      tool_calls: message.toolCalls?.map(({ id, name, arguments: args }) => ({
        id,
        type: 'function',
        function: { name, arguments: args },
      })),
    };
  }
  return { role, content };
}

function readResponse(raw: unknown): ChatResponse {
  if (!isRecord(raw) || !Array.isArray(raw.choices)) throw invalidResponse();
  const choice: unknown = raw.choices[0];
  if (!isRecord(choice) || !isRecord(choice.message) || choice.message.role !== 'assistant') {
    throw invalidResponse();
  }

  const { content, refusal, tool_calls } = choice.message;
  if (content != null && typeof content !== 'string') throw invalidResponse();
  if (refusal != null && typeof refusal !== 'string') throw invalidResponse();

  return {
    content: content ?? refusal ?? '',
    toolCalls: readToolCalls(tool_calls),
    model: typeof raw.model === 'string' ? raw.model.trim() || undefined : undefined,
    usage: readUsage(raw.usage),
    usageReported: raw.usage != null,
    finishReason: readFinishReason(choice.finish_reason),
    raw,
  };
}

function readToolCalls(value: unknown): ChatToolCall[] | undefined {
  if (value == null) return undefined;
  if (!Array.isArray(value)) throw invalidResponse();

  return value.map((call: unknown) => {
    if (
      !isRecord(call) ||
      call.type !== 'function' ||
      typeof call.id !== 'string' ||
      !isRecord(call.function)
    ) {
      throw invalidResponse();
    }
    const { name, arguments: args } = call.function;
    if (typeof name !== 'string' || typeof args !== 'string') throw invalidResponse();
    return { id: call.id, name, arguments: args };
  });
}

function readUsage(value: unknown): ChatUsage {
  if (value == null) return { inputTokens: 0, outputTokens: 0 };
  if (
    !isRecord(value) ||
    !isTokenCount(value.prompt_tokens) ||
    !isTokenCount(value.completion_tokens)
  ) {
    throw invalidResponse();
  }
  return { inputTokens: value.prompt_tokens, outputTokens: value.completion_tokens };
}

function readFinishReason(value: unknown): ChatFinishReason {
  switch (value) {
    case 'stop':
    case 'length':
    case 'tool_calls':
    case 'content_filter':
      return value;
    default:
      return 'unknown';
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function isTokenCount(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;
}

function invalidResponse() {
  return new OpenAIProviderError('OpenAI returned an invalid chat completion.');
}
