import { execFile } from 'node:child_process';
import { join } from 'node:path';
import { promisify } from 'node:util';
import type { ExecContext } from '@traceai/engine';
import { NodeExecutionError } from './execution-error';

const MAX_PAYLOAD_BYTES = 1024 * 1024;
const WALL_LIMIT_MS = 10_000;
const executeFile = promisify(execFile);
const sandboxEntry = join(__dirname, 'javascript-sandbox.mjs');

type SandboxReply =
  | { status: 'success'; output: unknown; logs: string[] }
  | { status: 'error'; code: 'timeout' | 'sandbox-error'; message: string; logs: string[] };

export async function executeJavaScript(
  code: string,
  context: ExecContext,
  attemptDeadline: number,
): Promise<unknown> {
  const deadline = Math.min(attemptDeadline, performance.now() + WALL_LIMIT_MS);
  const checkDeadline = () => {
    context.signal.throwIfAborted();
    if (performance.now() >= deadline) {
      throw new NodeExecutionError('timeout', 'JavaScript exceeded its time limit.');
    }
  };

  const input = JSON.stringify(context.input ?? null);
  if (Buffer.byteLength(input) > MAX_PAYLOAD_BYTES || Buffer.byteLength(code) > MAX_PAYLOAD_BYTES) {
    throw new NodeExecutionError('sandbox-error', 'JavaScript input or code exceeds 1 MiB.');
  }
  checkDeadline();

  let reply: SandboxReply;
  try {
    const execution = executeFile(process.execPath, ['--no-node-snapshot', sandboxEntry], {
      // The child needs no service environment variables.
      env: {},
      windowsHide: true,
      signal: context.signal,
      timeout: Math.max(1, Math.ceil(deadline - performance.now())),
      killSignal: 'SIGKILL',
      // JSON output plus the largest permitted encoded log batch.
      maxBuffer: MAX_PAYLOAD_BYTES + 256 * 1024,
    });
    // An abort can close the pipe while the request is being sent.
    execution.child.stdin?.on('error', () => undefined);
    execution.child.stdin?.end(JSON.stringify({ code, input }));
    const { stdout } = await execution;
    reply = JSON.parse(stdout) as SandboxReply;
  } catch {
    checkDeadline();
    throw new NodeExecutionError('sandbox-error', 'The JavaScript sandbox could not complete.');
  }

  for (const message of reply.logs) context.log(message);
  checkDeadline();
  if (reply.status === 'error') throw new NodeExecutionError(reply.code, reply.message);
  return reply.output;
}
