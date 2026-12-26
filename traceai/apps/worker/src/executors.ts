import type { ExecContext, NodeResult } from '@traceai/engine';
import { MockProvider, MockProviderError, OpenAIProvider, OpenAIProviderError, type LLMProvider } from '@traceai/llm';
import { delayConfig, getNodeDefinition, httpConfig, javascriptConfig, llmConfig, mergeConfig } from '@traceai/nodes';
import { SpanKind, withSpan } from '@traceai/telemetry/spans';
import { classifyExecutionError, NodeExecutionError, traceFailureSummary } from './execution-error';
import { executeHttp, mockHttp } from './http-executor';
import { executeJavaScript } from './javascript-executor';
import type { StepCompletion } from './advance';

type NodeOutput =
  | Omit<Extract<NodeResult, { status: 'success' }>, 'logs' | 'durationMs'>
  | Omit<Extract<NodeResult, { status: 'waiting' }>, 'logs' | 'durationMs'>;
type NodeExecutionContext = Omit<ExecContext, 'signal'> & { signal?: AbortSignal };
type SideEffectExecutor = {
  execute(context: ExecContext, apiKey?: string): Promise<NodeOutput>;
  mock(context: ExecContext): NodeOutput | Promise<NodeOutput>;
};
const mockProvider = new MockProvider();
const openai = new OpenAIProvider();
const sideEffectExecutors: Readonly<Partial<Record<string, SideEffectExecutor>>> = {
  llm: {
    execute: executeLlm,
    mock: (context) => chat(context, parseConfig(llmConfig, context), mockProvider),
  },
  http: {
    execute: async (context) => ({
      status: 'success',
      output: await executeHttp(parseConfig(httpConfig, context), context),
    }),
    mock: (context) => ({
      status: 'success',
      output: mockHttp(parseConfig(httpConfig, context), context.idempotencyKey),
    }),
  },
};

function providerError(error: unknown, token: string | undefined) {
  if (error instanceof OpenAIProviderError) {
    const { status, retryAfter, reason } = error;
    return new NodeExecutionError('provider-error', error.message, error.retryable, {
      status,
      retryAfter: token && retryAfter?.includes(token) ? undefined : retryAfter,
      ...(reason && { reason }),
    });
  }
  if (error instanceof MockProviderError) {
    return new NodeExecutionError('provider-error', error.message, error.retryable);
  }
  return error;
}

function traceMessage(role: 'user' | 'assistant', content: string) {
  return JSON.stringify([{ role, parts: [{ type: 'text', content }] }]);
}

function parseConfig<T>(
  schema: { safeParse(value: unknown): { success: true; data: T } | { success: false } },
  context: ExecContext,
): T {
  const result = schema.safeParse(context.config);
  if (!result.success)
    throw new NodeExecutionError('invalid-config', 'The node configuration is invalid.');
  return result.data;
}

export async function executeNode(
  context: NodeExecutionContext,
  apiKey?: string,
): Promise<StepCompletion> {
  const start = performance.now();
  const timeoutMs = context.settings.timeoutSeconds * 1000;
  const deadline = start + timeoutMs;
  const timeout = new AbortController();
  const signal = context.signal
    ? AbortSignal.any([context.signal, timeout.signal])
    : timeout.signal;
  const abortForTimeout = () => timeout.abort(new DOMException('Node timed out.', 'TimeoutError'));
  const timer = setTimeout(abortForTimeout, timeoutMs);
  const markTimeoutIfElapsed = () => {
    // A result can arrive before the event loop gets to run the timer callback.
    if (!signal.aborted && performance.now() >= deadline) abortForTimeout();
  };
  const logs: string[] = [];
  const durationMs = () => Math.round(performance.now() - start);
  const log = (message: string) => {
    logs.push(message);
    context.log(message);
  };
  try {
    markTimeoutIfElapsed();
    signal.throwIfAborted();
    const result = await runNode({ ...context, signal, log }, apiKey, deadline);
    markTimeoutIfElapsed();
    signal.throwIfAborted();
    return { ...result, logs, durationMs: durationMs() };
  } catch (error) {
    markTimeoutIfElapsed();
    const failure = classifyExecutionError(error, signal);
    return {
      status: 'error',
      error: {
        code: failure.code,
        message: failure.message,
        retryable: failure.retryable,
        nodeId: context.nodeId,
        details: failure.details,
      },
      logs,
      durationMs: durationMs(),
    };
  } finally {
    clearTimeout(timer);
  }
}

async function executeLlm(context: ExecContext, apiKey?: string): Promise<NodeOutput> {
  const config = parseConfig(llmConfig, context);
  if (config.provider === 'mock') return chat(context, config, mockProvider);
  if (config.provider !== 'openai') {
    throw new NodeExecutionError(
      'invalid-config',
      'This worker supports the mock and OpenAI providers.',
    );
  }
  if (!config.credentialId) return chat(context, config, openai, apiKey);
  if (!context.useCredential) {
    throw new NodeExecutionError(
      'invalid-config',
      'Stored credentials are unavailable on this worker.',
    );
  }
  return context.useCredential(
    config.credentialId,
    'openai',
    context.signal,
    async (value) => {
      const key = value.toString('utf8');
      if (!key || /[^\x21-\x7e]/.test(key)) {
        throw new NodeExecutionError(
          'invalid-config',
          'The selected OpenAI credential is invalid.',
        );
      }
      return chat(context, config, openai, key);
    },
  );
}

async function chat(
  context: ExecContext,
  config: ReturnType<typeof llmConfig.parse>,
  provider: LLMProvider,
  key?: string,
): Promise<NodeOutput> {
  const token = key?.trim();
  const captureContent = process.env.TRACE_CAPTURE_LLM_CONTENT === 'true';
  const response = await withSpan(
    'gen_ai.chat',
    {
      kind: SpanKind.CLIENT,
      attributes: {
        'gen_ai.operation.name': 'chat',
        'gen_ai.provider.name': provider.id,
        'gen_ai.request.model': token && config.model.includes(token) ? undefined : config.model,
      },
    },
    async (span) => {
      if (captureContent && !(token && config.prompt.includes(token))) {
        span.setAttribute('gen_ai.input.messages', traceMessage('user', config.prompt));
      }
      try {
        const result = await provider.chat(
          {
            model: config.model,
            messages: [{ role: 'user', content: config.prompt }],
            temperature: config.temperature,
            maxTokens: config.maxTokens,
          },
          { signal: context.signal, apiKey: token, idempotencyKey: context.idempotencyKey },
        );
        if (result.model && !(token && result.model.includes(token))) {
          span.setAttribute('gen_ai.response.model', result.model);
        }
        if (result.usageReported) {
          span.setAttributes({
            'gen_ai.usage.input_tokens': result.usage.inputTokens,
            'gen_ai.usage.output_tokens': result.usage.outputTokens,
          });
        }
        if (result.finishReason !== 'unknown') {
          span.setAttribute('gen_ai.response.finish_reasons', [result.finishReason]);
        }
        if (token && result.content.includes(token)) {
          throw new NodeExecutionError('provider-error', 'The provider response contained credential data.');
        }
        if (captureContent) {
          span.setAttribute('gen_ai.output.messages', traceMessage('assistant', result.content));
        }
        return result;
      } catch (error) {
        const failure = providerError(error, token);
        const traceError = classifyExecutionError(failure, context.signal);
        span.setAttributes({
          'error.type': traceError.code,
          'error.message': traceFailureSummary(traceError),
        });
        throw failure;
      }
    },
  );
  return { status: 'success', output: response.content, usage: response.usage };
}

async function runNode(
  context: ExecContext,
  apiKey: string | undefined,
  deadline: number,
): Promise<NodeOutput> {
  if (getNodeDefinition(context.nodeType)?.sideEffect) {
    const executor = sideEffectExecutors[context.nodeType];
    if (!executor) {
      throw new NodeExecutionError('invalid-config', 'This node type has no side-effect executor.');
    }
    return context.safeMode ? executor.mock(context) : executor.execute(context, apiKey);
  }

  switch (context.nodeType) {
    case 'condition': {
      const result = context.config.expression;
      if (typeof result !== 'boolean') {
        throw new NodeExecutionError(
          'invalid-config',
          'The condition expression must evaluate to a boolean.',
        );
      }
      return { status: 'success', output: context.input, branch: result ? 'true' : 'false' };
    }
    case 'delay': {
      const { seconds, until } = parseConfig(delayConfig, context);
      const now = Date.now();
      const wakeAt = until ? Date.parse(until) : now + seconds * 1000;
      if (!Number.isFinite(wakeAt)) {
        throw new NodeExecutionError('invalid-config', 'The Delay timestamp is invalid.');
      }
      return wakeAt <= now
        ? { status: 'success', output: context.input }
        : { status: 'waiting', resumeAt: new Date(wakeAt) };
    }
    case 'merge':
      parseConfig(mergeConfig, context);
      return { status: 'success', output: context.input };
    case 'javascript':
      return {
        status: 'success',
        output: await executeJavaScript(
          parseConfig(javascriptConfig, context).code,
          context,
          deadline,
        ),
      };
    default:
      throw new NodeExecutionError('invalid-config', 'This node type has no executor.');
  }
}
