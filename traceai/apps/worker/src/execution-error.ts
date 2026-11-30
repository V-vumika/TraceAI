import type { StepErrorCode } from '@traceai/engine';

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
