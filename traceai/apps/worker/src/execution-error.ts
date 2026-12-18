import type { StepError, StepErrorCode } from '@traceai/engine';

const failureSummaries: Record<StepErrorCode, string> = {
  'invalid-config': 'The node configuration is invalid',
  'expression-error': 'An expression could not be evaluated',
  'http-error': 'HTTP request failed',
  'provider-error': 'The model provider request failed',
  'sandbox-error': 'JavaScript execution failed',
  timeout: 'The node timed out',
  cancelled: 'Execution was cancelled',
  internal: 'The node could not be executed',
};

export function traceFailureSummary({ code, details }: Pick<StepError, 'code' | 'details'>): string {
  const summary = failureSummaries[code];
  if ((code === 'http-error' || code === 'provider-error') && details &&
    typeof details === 'object' && 'reason' in details && details.reason === 'invalid-json') {
    return code === 'http-error'
      ? 'The HTTP response contains invalid JSON.'
      : 'The model provider returned invalid JSON.';
  }
  // Only a known numeric HTTP status can add detail to the fixed summary.
  if ((code === 'http-error' || code === 'provider-error') && details &&
    typeof details === 'object' && 'status' in details &&
    typeof details.status === 'number' && Number.isInteger(details.status) &&
    details.status >= 100 && details.status <= 599) {
    return `${summary} (HTTP ${details.status}).`;
  }
  return `${summary}.`;
}

export class NodeExecutionError extends Error {
  constructor(
    readonly code: StepErrorCode,
    message: string,
    readonly retryable = code === 'timeout',
    readonly details?: unknown,
  ) {
    super(message);
  }
}

export function classifyExecutionError(error: unknown, signal: AbortSignal): NodeExecutionError {
  if (signal.aborted) {
    return signal.reason?.name === 'TimeoutError'
      ? new NodeExecutionError('timeout', 'The node exceeded its time limit.')
      : new NodeExecutionError('cancelled', 'Execution was cancelled.');
  }
  if (error instanceof NodeExecutionError) return error;
  return new NodeExecutionError('internal', 'The node could not be executed.');
}
