const { createRequire } = require('node:module');
const { resolve } = require('node:path');

// This preload runs only in the crash harness's worker processes, including replacements.
const fromWorker = createRequire(resolve(__dirname, '../../apps/worker/package.json'));
const Redis = fromWorker('ioredis');
const { MockProvider } = fromWorker('@traceai/llm');
const redis = new Redis(process.env.REDIS_URL, {
  maxRetriesPerRequest: 0,
  autoResendUnfulfilledCommands: false,
  commandTimeout: 5_000,
});
const chat = MockProvider.prototype.chat;
MockProvider.prototype.chat = async function (request, options) {
  // The two prompts include the node's operation and the run's unique ticket.
  // Count at the mock boundary, independently of the later step completion transaction.
  await redis.hincrby('traceai_bench:mock_calls', request.messages[0].content, 1);
  return chat.call(this, request, options);
};
