import { Buffer } from 'node:buffer';
import { readFileSync } from 'node:fs';
import process from 'node:process';
import ivm from 'isolated-vm';

const MAX_PAYLOAD_BYTES = 1024 * 1024;
const EVALUATION_LIMIT_MS = 5_000;

function failure(message, code = 'sandbox-error', logs = []) {
  return { status: 'error', code, message, logs };
}

function evaluate({ code, input }) {
  const isolate = new ivm.Isolate({ memoryLimit: 64 });
  try {
    const context = isolate.createContextSync();
    // The isolate receives only JSON text and defines its own console without host callbacks.
    const encoded = context.evalSync(
      `(() => {
        const { stringify, parse } = JSON;
        const { defineProperty, freeze, setPrototypeOf } = Object;
        const compile = Function;
        const asString = String;
        const slice = Function.prototype.call.bind(String.prototype.slice);
        const GuestPromise = Promise;
        const logs = setPrototypeOf([], null);
        const reply = (result) => stringify(setPrototypeOf({ ...result, logs }, null));
        const invalid = (message) => reply({ status: 'error', message });
        defineProperty(globalThis, 'WebAssembly', { value: undefined });
        defineProperty(globalThis, 'console', { value: freeze({
          log(...values) {
            if (logs.length >= 20) return;
            let line = '';
            for (let index = 0; index < values.length && index < 8; index++) {
              const value = values[index];
              const type = typeof value;
              if (index > 0) line += ' ';
              line += type === 'string' || type === 'number' || type === 'boolean'
                ? slice(asString(value), 0, 200)
                : '[' + type + ']';
            }
            logs[logs.length] = line;
          },
        }) });
        try {
          const main = compile('input', ${JSON.stringify("'use strict';\n" + code)});
          const value = main(parse(${JSON.stringify(input)}));
          if (value instanceof GuestPromise) {
            return invalid('JavaScript must return a synchronous JSON value.');
          }
          const output = stringify(value);
          if (typeof output !== 'string') return invalid('JavaScript must return a JSON value.');
          if (output.length > ${MAX_PAYLOAD_BYTES}) return invalid('JavaScript output exceeds 1 MiB.');
          return reply({ status: 'success', output });
        } catch {
          return invalid('JavaScript failed in the sandbox or returned a value that cannot be serialized as JSON.');
        }
      })()`,
      { timeout: EVALUATION_LIMIT_MS, filename: 'workflow-node.js' },
    );
    const result = JSON.parse(encoded);
    if (result.status === 'error') return failure(result.message, 'sandbox-error', result.logs);
    if (Buffer.byteLength(result.output) > MAX_PAYLOAD_BYTES) {
      return failure('JavaScript output exceeds 1 MiB.', 'sandbox-error', result.logs);
    }
    return { status: 'success', output: JSON.parse(result.output), logs: result.logs };
  } catch (error) {
    if (error instanceof Error && error.message === 'Script execution timed out.') {
      return failure('JavaScript exceeded its five-second evaluation limit.', 'timeout');
    }
    return failure('The JavaScript sandbox could not complete.');
  } finally {
    if (!isolate.isDisposed) isolate.dispose();
  }
}

let result;
try {
  result = evaluate(JSON.parse(readFileSync(0, 'utf8')));
} catch {
  result = failure('The JavaScript sandbox could not complete.');
}
process.stdout.write(JSON.stringify(result));
