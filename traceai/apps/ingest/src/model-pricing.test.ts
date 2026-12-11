import { afterEach, expect, it, vi } from 'vitest';
import { createTraceCostEnricher } from './model-pricing';
import type { TraceAttribute, TraceBatch } from './otlp';

const price = {
  provider: 'openai',
  model: 'chat-model',
  effectiveFrom: '2026-04-01',
  inputPer1m: '2',
  outputPer1m: '4',
};
const usage: TraceAttribute[] = [
  { key: 'gen_ai.provider.name', value: { stringValue: price.provider } },
  { key: 'gen_ai.request.model', value: { stringValue: price.model } },
  { key: 'gen_ai.usage.input_tokens', value: { intValue: '1000' } },
  { key: 'gen_ai.usage.output_tokens', value: { intValue: 0 } },
];

function makeBatch(day: string, attributes = usage) {
  const time = (BigInt(Date.parse(day)) * 1_000_000n).toString();
  const span = {
    traceId: '7B2819DB126BDB5ACA27A2089F7F4FF3',
    spanId: '0A7E3BA732CFD2EB',
    name: 'gen_ai.chat',
    startTimeUnixNano: time,
    endTimeUnixNano: time,
    attributes: [...attributes],
  };
  return {
    batch: { resourceSpans: [{ scopeSpans: [{ spans: [span] }] }] } satisfies TraceBatch,
    cost: () => span.attributes.find(({ key }) => key === 'traceai.cost.usd')?.value?.doubleValue,
  };
}

afterEach(() => vi.useRealTimers());

it('selects the latest price in effect on the span UTC start date', async () => {
  const load = vi.fn(async () => [
    { ...price, effectiveFrom: '2026-06-01', inputPer1m: '3.5' },
    price,
    { ...price, effectiveFrom: '2026-05-01', inputPer1m: '3' },
  ]);
  const enrich = createTraceCostEnricher(load, vi.fn());
  const current = makeBatch('2026-05-31T23:59:59.999Z');
  const historical = makeBatch('2026-04-01T00:00:00Z');
  const upcoming = makeBatch('2026-06-01T00:00:00Z');
  const old = makeBatch('2026-03-31T23:59:59.999Z');
  await Promise.all([current, historical, upcoming, old].map(({ batch }) => enrich(batch)));
  expect(load).toHaveBeenCalledTimes(1);
  expect(current.cost()).toBe(0.003);
  expect(historical.cost()).toBe(0.002);
  expect(upcoming.cost()).toBe(0.0035);
  expect(old.cost()).toBeUndefined();
});

it('retains exact zero costs and leaves unpriced or incomplete usage without an estimate', async () => {
  const enrich = createTraceCostEnricher(async () => [
    price, { ...price, model: 'free-model', inputPer1m: '0', outputPer1m: '0' },
  ], vi.fn());
  const free = makeBatch('2026-05-01', [...usage, {
    key: 'gen_ai.response.model', value: { stringValue: 'free-model' },
  }]);
  const unknown = makeBatch('2026-05-01', [...usage, {
    key: 'gen_ai.response.model', value: { stringValue: 'unknown-model' },
  }]);
  const missing = makeBatch('2026-05-01', [...usage.slice(0, -1), {
    key: 'traceai.cost.usd', value: { doubleValue: 100 },
  }]);
  const invalid = makeBatch('2026-05-01', [...usage.slice(0, -1), {
    key: 'gen_ai.usage.output_tokens', value: { intValue: '-1' },
  }]);
  await Promise.all([free, unknown, missing, invalid].map(({ batch }) => enrich(batch)));
  expect(free.cost()).toBe(0);
  expect(unknown.cost()).toBeUndefined();
  expect(missing.cost()).toBeUndefined();
  expect(invalid.cost()).toBeUndefined();
});

it('reuses the last catalog on lookup failure and picks up changes on the next refresh', async () => {
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(new Date('2026-05-01T10:00:00Z'));
  const load = vi.fn<() => Promise<typeof price[]>>()
    .mockRejectedValueOnce(new Error('initial pricing lookup failed'))
    .mockResolvedValueOnce([price])
    .mockRejectedValueOnce(new Error('pricing refresh failed'))
    .mockResolvedValueOnce([{ ...price, inputPer1m: '8' }]);
  const warn = vi.fn();
  const enrich = createTraceCostEnricher(load, warn);

  const costs = [];
  for (let minute = 0; minute < 4; minute++) {
    vi.setSystemTime(new Date('2026-05-01T10:0' + minute + ':00Z'));
    const attempt = makeBatch('2026-05-01');
    await enrich(attempt.batch);
    costs.push(attempt.cost());
  }
  expect(costs).toEqual([undefined, 0.002, 0.002, 0.008]);
  expect(load).toHaveBeenCalledTimes(4);
  expect(warn).toHaveBeenCalledTimes(2);
});
