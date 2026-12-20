import { describe, expect, it } from 'vitest';
import { compileEvalScorers, EvalScorerConfigError, prepareEvalScorers } from './eval-scorers';

describe('deterministic evaluation scorers', () => {
  it('matches JSON by value, preserving array order and JSON null', () => {
    const score = compileEvalScorers([{ type: 'exact' }]);
    expect(score({ status: 'ok', values: [0, null] }, { values: [0, null], status: 'ok' })).toEqual([
      { scorer: 'exact', score: 1, passed: true },
    ]);
    expect(score([null, 0], [0, null])[0]?.passed).toBe(false);
    expect(score(0, '0')[0]?.passed).toBe(false);
    expect(score(null, null)[0]?.passed).toBe(true);
    expect(score(null)[0]?.reasoning).toContain('No expected output');
    expect(score(undefined, null)[0]?.reasoning).toContain('No output');
  });

  it('finds text substrings and complete JSON array elements', () => {
    const score = compileEvalScorers([{ type: 'contains' }]);
    expect(score('ticket needs review', 'needs')[0]?.passed).toBe(true);
    expect(score('ticket needs review', 'Needs')[0]?.passed).toBe(false);
    expect(score([{ status: 'open', id: 5 }], { id: 5, status: 'open' })[0]?.passed).toBe(true);
    expect(score([{ status: 'open', id: 5 }], { id: 5 })[0]?.passed).toBe(false);
    expect(score({ status: 'open' }, 'open')[0]?.passed).toBe(false);
    expect(score('ticket')[0]?.reasoning).toContain('No value');
  });

  it('lets contains use a configured value in place of the item expectation', () => {
    const score = compileEvalScorers([
      { type: 'contains', config: { value: 'billing' } }, { type: 'contains', config: { value: null } },
    ]);
    expect(score('billing ticket', 'support').map((result) => result.passed)).toEqual([true, false]);
    expect(score(['support', null], 'support').map((result) => result.passed)).toEqual([false, true]);
  });

  it('matches regex substrings, supports flags, and can repeat the same check', () => {
    const score = compileEvalScorers([
      { type: 'regex', config: { pattern: 'ticket-[0-9]+' } },
      { type: 'regex', config: { pattern: '^ticket-[0-9]+$', flags: 'im' } },
    ]);
    expect(score('found ticket-42').map((result) => result.passed)).toEqual([true, false]);
    expect(score('header\nTICKET-42\nfooter').map((result) => result.passed)).toEqual([false, true]);
    expect(score('header\nTICKET-42\nfooter')[1]?.passed).toBe(true);
    expect(score({ ticket: 42 }).every((result) => !result.passed)).toBe(true);
  });

  it('validates nested JSON and uses the right schema pattern for each field', () => {
    const score = compileEvalScorers([{ type: 'json_schema', config: { schema: {
      type: 'object',
      required: ['ticket', 'tags'],
      properties: {
        ticket: { type: 'string', pattern: '^T-[0-9]+$' },
        tags: { type: 'array', items: { type: 'string', pattern: '^[a-z]+$' }, minItems: 1 },
      },
      additionalProperties: false,
    } } }]);
    expect(score({ ticket: 'T-42', tags: ['billing'] })[0]?.passed).toBe(true);
    expect(score({ ticket: 'T-42', tags: ['T-42'] })[0]?.passed).toBe(false);
    expect(score({ ticket: 'billing', tags: ['billing'] })[0]?.passed).toBe(false);
    expect(score({ ticket: 'T-42' })[0]?.passed).toBe(false);
    expect(score('{"ticket":"T-42","tags":["billing"]}')[0]?.passed).toBe(false);
  });

  it('supports boolean schemas, JSON null, and reference-like keys in data', () => {
    const score = compileEvalScorers([
      { type: 'json_schema', config: { schema: true } },
      { type: 'json_schema', config: { schema: false } },
      { type: 'json_schema', config: { schema: { const: { $ref: 'literal value' } } } },
    ]);
    expect(score(null).map((result) => result.passed)).toEqual([true, false, false]);
    expect(score(undefined).map((result) => result.passed)).toEqual([false, false, false]);
    expect(score({ $ref: 'literal value' }).map((result) => result.passed)).toEqual([true, false, true]);
  });

  it('compares JSON objects with method-like keys in equality rules', () => {
    const first = { valueOf: 0 };
    const second = { valueOf: 1 };
    const score = compileEvalScorers([
      { type: 'json_schema', config: { schema: { const: first } } },
      { type: 'json_schema', config: { schema: { enum: [first, second] } } },
      { type: 'json_schema', config: { schema: { type: 'array', uniqueItems: true } } },
    ]);
    expect(score(first).map((result) => result.passed)).toEqual([true, true, false]);
    expect(score(second).map((result) => result.passed)).toEqual([false, true, false]);
    expect(score([first, second])[2]?.passed).toBe(true);
    expect(score([first, { ...first }])[2]?.passed).toBe(false);
  });

  it.each([
    ['<', 6, true], ['<', 7, false], ['<=', 7, true], ['=', 7, true], ['=', 8, false],
    ['>=', 7, true], ['>', 7, false], ['>', 8, true],
  ])('compares numeric outputs with %s for %s', (operator, output, passed) => {
    const score = compileEvalScorers([{ type: 'numeric', config: { operator, threshold: 7 } }]);
    expect(score(output)[0]).toMatchObject({ scorer: 'numeric', passed, score: passed ? 1 : 0 });
    expect(score('7')[0]?.passed).toBe(false);
    expect(score(Infinity)[0]?.passed).toBe(false);
  });

  it.each([
    [{ type: 'unknown' }, 'Choose exact'],
    [{ type: 'exact', config: { value: 1 } }, 'accepts no settings'],
    [{ type: 'regex', config: { pattern: '[' } }, 'invalid or uses syntax unsupported'],
    [{ type: 'regex', config: { pattern: '.', flags: 'g' } }, 'Regex flags'],
    [{ type: 'numeric', config: { operator: '>', threshold: '2' } }, 'finite numeric threshold'],
    [{ type: 'numeric', config: { operator: 'invalid', threshold: 2 } }, 'numeric operator'],
    [{ type: 'json_schema', config: { schema: { type: 'made-up' } } }, 'valid inline Draft 7'],
    [{ type: 'json_schema', config: { schema: { properties: { item: { $ref: '#' } } } } }, 'without references'],
  ])('rejects invalid scorer settings with an indexed error', (spec, message) => {
    let error: unknown;
    try {
      compileEvalScorers([{ type: 'exact' }, spec]);
    } catch (cause) {
      error = cause;
    }
    expect(error).toBeInstanceOf(EvalScorerConfigError);
    expect(error).toHaveProperty('message', expect.stringMatching(/^Scorer 2\. /));
    expect(error).toHaveProperty('message', expect.stringContaining(message));
  });

  it('keeps schema scoring bounded and allows evaluations without scorers', () => {
    const score = compileEvalScorers([{ type: 'json_schema', config: { schema: true } }]);
    expect(score(Array.from({ length: 1_025 }, () => 0))[0]?.reasoning).toContain('limits');
    expect(compileEvalScorers([])(null)).toEqual([]);
  });

  it('can score saved settings when one older scorer has an invalid configuration', () => {
    const score = compileEvalScorers([
      { type: 'regex', config: { pattern: '[' } }, { type: 'exact' },
    ], { invalidConfig: 'fail-scorer' });
    expect(score(false, false)).toEqual([
      { scorer: 'regex', score: 0, passed: false, reasoning: expect.stringContaining('Scorer 1') },
      { scorer: 'exact', score: 1, passed: true },
    ]);
    expect(score(undefined, false)[1]?.reasoning).toBe('No output was recorded.');
  });

  it('prepares judge settings in order and defaults the pass threshold', () => {
    const scorers = prepareEvalScorers([
      { type: 'exact' }, { type: 'llm_judge', config: { model: ' example-model ', rubric: ' Grade tone. ' } },
    ]);
    expect(scorers[0]).toMatchObject({ kind: 'deterministic' });
    expect(scorers[1]).toEqual({ kind: 'judge', config: { model: 'example-model', rubric: 'Grade tone.', passThreshold: 0.5 } });
    expect(() => prepareEvalScorers([{ type: 'llm_judge', config: { model: 'example-model' } }])).toThrow('rubric');
    expect(() => prepareEvalScorers([
      { type: 'llm_judge', config: { model: 'example-model', rubric: 'Grade tone.', passThreshold: 1.1 } },
    ])).toThrow('pass threshold');
  });
});
