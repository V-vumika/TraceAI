import { expect, it } from 'vitest';
import { createPiiRedactor } from './redaction';

it.each([
  ["o'connor+trace@Example.test", '[REDACTED]'],
  ['Call +1 (415) 555-2671 or 415-555-0100.', 'Call [REDACTED] or [REDACTED].'],
  ['Contact +44 20 7946 0958 or 14155550100.', 'Contact [REDACTED] or [REDACTED].'],
  ['Card 4111-1111-1111-1111 or 378282246310005', 'Card [REDACTED] or [REDACTED]'],
  ['Model gpt-4-2024-08-06 returned 42 tokens.', 'Model gpt-4-2024-08-06 returned 42 tokens.'],
  ['Trace 7B2819DB126BDB5ACA27A2089F7F4FF3', 'Trace 7B2819DB126BDB5ACA27A2089F7F4FF3'],
])('masks recognizable PII in %s', (input, expected) => {
  expect(createPiiRedactor()(input)).toBe(expected);
});

it('merges overlapping matches on the same text, including after Unicode characters', () => {
  const redact = createPiiRedactor(JSON.stringify({ patterns: ['(?i)case-[0-9]+ alice', 'example'] }));
  expect(redact('☺️ 📩 Case-123 alice@example.test and case-456 alice')).toBe(
    '☺️ 📩 [REDACTED] and [REDACTED]',
  );
});

it('lets operators disable individual built-in detectors and add patterns', () => {
  const redact = createPiiRedactor(JSON.stringify({
    email: false,
    card: false,
    patterns: ['INC-[0-9]{6}'],
  }));
  expect(redact('alice@example.test 4111-1111-1111-1111 INC-123456 +14155552671')).toBe(
    'alice@example.test 4111-1111-1111-1111 [REDACTED] [REDACTED]',
  );
});

it('rejects invalid settings and unsupported custom regex syntax without printing patterns', () => {
  expect(() => createPiiRedactor('not json')).toThrow('INGEST_REDACTION_RULES');
  expect(() => createPiiRedactor('{"email":"false"}')).toThrow('INGEST_REDACTION_RULES');
  expect(() => createPiiRedactor(JSON.stringify({ patterns: ['(internal-value)\\1'] })))
    .toThrow('Invalid RE2 pattern at position 1 in INGEST_REDACTION_RULES.');
});
