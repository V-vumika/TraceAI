// Preload only in a disposable load-test worker. Keep real providers untouched.
const { createRequire } = require('node:module');
const { resolve } = require('node:path');
const fromWorker = createRequire(resolve(__dirname, '../../apps/worker/package.json'));
const { MockProvider } = fromWorker('@traceai/llm');
const timedMock = new MockProvider({ latencyMs: 200 });
MockProvider.prototype.chat = MockProvider.prototype.chat.bind(timedMock);
