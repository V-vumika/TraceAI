import { expect, it } from 'vitest';
import { runErrorHint } from './run-error-hints';

it.each([
  [{ code: 'http-error', details: { status: 401 } }, 'Credentials rejected', 'authentication header'],
  [{ code: 'provider-error', message: 'OpenAI request failed (HTTP 401).' }, 'Credentials rejected', 'model node'],
  [{ code: 'http-error', details: { status: 429 } }, 'Request limit reached', 'Wait before trying again'],
  [{ message: 'HTTP request failed (429).' }, 'Request limit reached', 'request limit'],
  [{ code: 'timeout', details: 'legacy detail' }, 'The step ran out of time', 'node’s timeout setting'],
  ['Workflow timed out.', 'The run reached its time limit', 'overall time limit'],
  [{ message: 'HTTP request failed (HTTP 504).' }, 'The service timed out', 'service’s availability'],
  [{ details: { status: 408 } }, 'The service timed out', 'response time'],
  [{ code: 'provider-error', details: { reason: 'invalid-json' } }, 'Invalid JSON', 'model provider’s response format'],
  [{ message: 'The HTTP response contains invalid JSON.' }, 'Invalid JSON', 'Content-Type'],
  [
    { code: 'invalid-config', message: 'HTTP headers must be a JSON object with valid string values.' },
    'Check the HTTP headers',
    'double-quoted header names',
  ],
] as const)('renders a hint for %j', (error, title, action) => {
  expect(runErrorHint(error)).toEqual({ title, action: expect.stringContaining(action) });
});

it.each([
  null,
  [],
  { code: 'cancelled', message: 'Execution was cancelled.' },
  { code: 'internal', message: 'Unexpected failure in job 429' },
  { code: 'provider-error', message: 'OpenAI returned an unreadable response.' },
  { details: { status: 503 }, message: 'Previous attempt saw HTTP 429.' },
])('keeps the original error without a hint for %j', (error) => {
  expect(runErrorHint(error)).toBeUndefined();
});
