import { describe, expect, it } from 'vitest';
import { groupedCostRows, metricWindow, timeSeriesRows } from './metric-series';

const now = Date.parse('2026-12-14T13:29:10Z');

describe('Dashboard metrics', () => {
  it('keeps the 30-day window within the API limit and includes the current minute', () => {
    expect(metricWindow('30d', now)).toEqual({
      from: '2026-11-14T13:30:00.000Z',
      to: '2026-12-14T13:30:00.000Z',
      groupBy: 'day',
    });
    expect(metricWindow('24h', now).groupBy).toBe('hour');
  });

  it('aligns missing buckets while preserving unavailable estimates and explicit zero cost', () => {
    const window = { from: '2026-12-12T09:00:00Z', to: '2026-12-12T12:00:00Z', groupBy: 'hour' } as const;
    const first = '2026-12-12T09:00:00Z';
    const last = '2026-12-12T11:00:00Z';
    const rows = timeSeriesRows(window, [
      { metric: 'runs', points: [{ key: first, value: 12 }] },
      { metric: 'success_rate', points: [{ key: last, value: 0.75 }] },
      { metric: 'cost_usd', points: [{ key: first, value: null }, { key: last, value: 0 }] },
      { metric: 'input_tokens', points: [{ key: first, value: '9007199254740993' }] },
      { metric: 'output_tokens', points: [] },
    ]);
    expect(rows.map(({ values }) => values)).toEqual([
      { runs: 12, success_rate: null, cost_usd: null, input_tokens: '9007199254740993', output_tokens: null },
      { runs: 0, success_rate: null, cost_usd: null, input_tokens: 0, output_tokens: null },
      { runs: 0, success_rate: 0.75, cost_usd: 0, input_tokens: 0, output_tokens: null },
    ]);
  });

  it('keeps the same model name from two providers separate and labels known workflows', () => {
    const rows = groupedCostRows([
      { key: 'same-model', provider: 'mock', value: 0 },
      { key: 'same-model', provider: 'openai', value: 0.12 },
      { key: null, provider: null, value: null },
    ], 'model', new Map());
    expect(rows.map(({ label }) => label)).toEqual(['openai / same-model', 'mock / same-model', 'Unknown model']);
    expect(new Set(rows.map(({ key }) => key)).size).toBe(3);
    expect(groupedCostRows([{ key: 'id', value: 0 }], 'workflow', new Map([['id', 'Ticket triage']]))[0]?.label)
      .toBe('Ticket triage');
  });
});
