// One simulated provider per batch. Keep the actual provider call counter independent
// of both the replay cache and the worker's PostgreSQL completion transaction.
function createMockService(provider, redis) {
  const replies = new Map();
  const signal = new AbortController().signal;
  return async function chat(request, key) {
    if (!key) throw new Error('Missing step idempotency key');
    const fingerprint = JSON.stringify(request);
    const previous = replies.get(key);
    if (previous) {
      if (previous.fingerprint !== fingerprint) throw new Error('Conflicting mock request');
      return previous.reply;
    }

    const reply = redis
      .hincrby('traceai_bench:mock_calls', request.messages[0].content, 1)
      .then(() => provider.chat(request, { signal, idempotencyKey: key }));
    replies.set(key, { fingerprint, reply });
    try {
      return await reply;
    } catch (error) {
      replies.delete(key);
      throw error;
    }
  };
}

module.exports = { createMockService };
