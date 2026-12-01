import type { ExecContext, NodeResult } from '@traceai/engine';
import { MockProvider, MockProviderError, OpenAIProvider, OpenAIProviderError } from '@traceai/llm';
import { httpConfig, javascriptConfig, llmConfig, mergeConfig } from '@traceai/nodes';
import { classifyExecutionError, NodeExecutionError } from './execution-error';
import { executeHttp } from './http-executor';
import { executeJavaScript } from './javascript-executor';
import type { StepCompletion } from './advance';

type NodeOutput = Pick<Extract<NodeResult, { status: 'success' }>, 'output' | 'branch' | 'usage'>;
type NodeExecutionContext = Omit<ExecContext, 'signal'> & { signal?: AbortSignal };
const mock = new MockProvider();
const openai = new OpenAIProvider();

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
    return { status: 'success', ...result, logs, durationMs: durationMs() };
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

async function runNode(
  context: ExecContext,
  apiKey: string | undefined,
  deadline: number,
): Promise<NodeOutput> {
  switch (context.nodeType) {
    case 'llm': {
      const config = parseConfig(llmConfig, context);
      if (config.provider === 'anthropic' && !context.safeMode) {
        throw new NodeExecutionError(
          'invalid-config',
          'This worker supports the mock and OpenAI providers.',
        );
      }
      const provider = config.provider === 'openai' && !context.safeMode ? openai : mock;
      try {
        const response = await provider.chat(
          {
            model: config.model,
            messages: [{ role: 'user', content: config.prompt }],
            temperature: config.temperature,
            maxTokens: config.maxTokens,
          },
          { signal: context.signal, apiKey: provider === openai ? apiKey : undefined },
        );
        return { output: response.content, usage: response.usage };
      } catch (error) {
        if (error instanceof OpenAIProviderError || error instanceof MockProviderError) {
          const details =
            error instanceof OpenAIProviderError
              ? { status: error.status, retryAfter: error.retryAfter }
              : undefined;
          throw new NodeExecutionError('provider-error', error.message, error.retryable, details);
        }
        throw error;
      }
    }
    case 'condition': {
      const result = context.config.expression;
      if (typeof result !== 'boolean') {
        throw new NodeExecutionError(
          'invalid-config',
          'The condition expression must evaluate to a boolean.',
        );
      }
      return { output: context.input, branch: result ? 'true' : 'false' };
    }
    case 'merge':
      parseConfig(mergeConfig, context);
      return { output: context.input };
    case 'http':
      return { output: await executeHttp(parseConfig(httpConfig, context), context) };
    case 'javascript':
      return {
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
