import release from '@jitl/quickjs-wasmfile-release-sync';
import type { ExecContext } from '@traceai/engine';
import { newQuickJSWASMModuleFromVariant, type QuickJSWASMModule } from 'quickjs-emscripten-core';
import { NodeExecutionError } from './execution-error';

const MAX_PAYLOAD_BYTES = 1024 * 1024;
let sandboxModule: Promise<QuickJSWASMModule> | undefined;

export async function executeJavaScript(
  code: string,
  context: ExecContext,
  attemptDeadline: number,
): Promise<unknown> {
  const input = JSON.stringify(context.input ?? null);
  if (Buffer.byteLength(input) > MAX_PAYLOAD_BYTES || Buffer.byteLength(code) > MAX_PAYLOAD_BYTES) {
    throw new NodeExecutionError('sandbox-error', 'JavaScript input or code exceeds 1 MiB.');
  }

  const quickjs = await (sandboxModule ??= newQuickJSWASMModuleFromVariant(release));
  // QuickJS runs synchronously, so it also checks the clock while the timer cannot run.
  const deadline = Math.min(attemptDeadline, performance.now() + 5000);
  const throwIfInterrupted = () => {
    context.signal.throwIfAborted();
    if (performance.now() >= deadline)
      throw new NodeExecutionError('timeout', 'JavaScript exceeded its time limit.');
  };
  throwIfInterrupted();
  const runtime = quickjs.newRuntime();
  try {
    runtime.setMemoryLimit(64 * 1024 * 1024);
    runtime.setMaxStackSize(512 * 1024);
    runtime.setInterruptHandler(() => context.signal.aborted || performance.now() >= deadline);
    const vm = runtime.newContext();
    try {
      let logCount = 0;
      vm.newObject().consume((console) => {
        vm.newFunction('log', (...values) => {
          if (logCount++ < 20) {
            context.log(
              values
                .slice(0, 8)
                .map((value) => {
                  const type = vm.typeof(value);
                  return type === 'string' || type === 'number' || type === 'boolean'
                    ? vm.getString(value).slice(0, 200)
                    : `[${type}]`;
                })
                .join(' '),
            );
          }
        }).consume((log) => vm.setProp(console, 'log', log));
        vm.setProp(vm.global, 'console', console);
      });

      const result = vm.evalCode(
        `(() => {
        const stringify = JSON.stringify;
        const GuestPromise = Promise;
        const output = ((input) => { 'use strict';\n${code}\n})(JSON.parse(${JSON.stringify(input)}));
        if (output instanceof GuestPromise) throw new Error('Expected a synchronous result.');
        return stringify(output);
      })()`,
        'node.js',
      );
      if (result.error) {
        result.error.dispose();
        throwIfInterrupted();
        throw new NodeExecutionError(
          'sandbox-error',
          'JavaScript failed in the sandbox or returned a value that cannot be serialized as JSON.',
        );
      }
      return result.value.consume((value) => {
        throwIfInterrupted();
        if (vm.typeof(value) !== 'string')
          throw new NodeExecutionError('sandbox-error', 'JavaScript must return a JSON value.');
        const output = vm.getString(value);
        if (Buffer.byteLength(output) > MAX_PAYLOAD_BYTES)
          throw new NodeExecutionError('sandbox-error', 'JavaScript output exceeds 1 MiB.');
        return JSON.parse(output) as unknown;
      });
    } finally {
      vm.dispose();
    }
  } finally {
    runtime.dispose();
  }
}
