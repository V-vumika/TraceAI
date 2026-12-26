const { createRequire } = require('node:module');
const { resolve } = require('node:path');

// This preload runs only in the crash harness's worker processes, including replacements.
const fromWorker = createRequire(resolve(__dirname, '../../apps/worker/package.json'));
const { MockProvider } = fromWorker('@traceai/llm');
const pending = new Map();
let sequence = 0;
process.on('message', ({ id, result, error }) => {
  const call = pending.get(id);
  if (!call) return;
  pending.delete(id);
  if (error) call.reject(new Error(error));
  else call.resolve(result);
});

// The provider lives in the parent, so killing a worker cannot erase its reply.
MockProvider.prototype.chat = async function (request, { signal, idempotencyKey }) {
  signal.throwIfAborted();
  const id = ++sequence;
  const abort = () => pending.get(id)?.reject(signal.reason);
  try {
    return await new Promise((resolve, reject) => {
      pending.set(id, { resolve, reject });
      signal.addEventListener('abort', abort, { once: true });
      process.send({ id, request, idempotencyKey }, (error) => {
        if (error) reject(error);
      });
    });
  } finally {
    signal.removeEventListener('abort', abort);
    pending.delete(id);
  }
};
