import type { StepErrorCode } from '@traceai/engine';

export class NodeExecutionError extends Error {
  constructor(
    readonly code: StepErrorCode,
    message: string,
    readonly retryable = false,
    readonly details?: unknown,
  ) {
    super(message);
  }
}
