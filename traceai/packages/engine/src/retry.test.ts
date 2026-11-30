import { afterEach, describe, expect, it, vi } from 'vitest';
import { calculateRetryDelayMs, type StepError } from './index';

const timeout: StepError = { code: 'timeout', message: 'Timed out', retryable: true };
const nowMs = Date.parse('1994-11-06T08:49:30Z');

afterEach(() => vi.restoreAllMocks());

function responseError(retryAfter: unknown, status = 429): StepError {
  return {
    code: 'http-error',
    message: 'Request failed',
    retryable: true,
    details: { status, retryAfter },
  };
}

describe('retry backoff', () => {
  it.each([
    [1, 750],
    [2, 1500],
    [3, 3000],
    [6, 22500],
    [2000, 22500],
  ])('uses exponential backoff from one-based attempt %i', (attempt, delayMs) => {
    vi.spyOn(Math, 'random').mockReturnValue(0.5);
    expect(calculateRetryDelayMs(timeout, attempt)).toBe(delayMs);
  });

  it('retains jitter at the local cap', () => {
    vi.spyOn(Math, 'random').mockReturnValueOnce(0).mockReturnValueOnce(0.99);
    const options = { baseDelayMs: 100, maxDelayMs: 400 };
    expect(calculateRetryDelayMs(timeout, 4, options)).toBe(200);
    expect(calculateRetryDelayMs(timeout, 4, options)).toBe(398);
  });

  it('does not calculate a delay for a non-retryable error', () => {
    expect(calculateRetryDelayMs({ ...responseError('60'), retryable: false }, 1)).toBeUndefined();
  });

  it.each([0, -1, 1.5, Infinity, NaN])('rejects invalid attempt %s', (attempt) => {
    expect(() => calculateRetryDelayMs(timeout, attempt)).toThrow(RangeError);
  });

  it.each([{ baseDelayMs: 0 }, { maxDelayMs: Infinity }, { nowMs: NaN }])(
    'rejects invalid backoff options %o',
    (options) => {
      expect(() => calculateRetryDelayMs(timeout, 1, options)).toThrow(RangeError);
    },
  );
});

describe('Retry-After', () => {
  it('uses the larger delay for retryable HTTP and provider failures', () => {
    vi.spyOn(Math, 'random').mockReturnValue(0.5);
    expect(calculateRetryDelayMs(responseError(' 060 '), 1)).toBe(60_000);
    expect(calculateRetryDelayMs(responseError('1'), 3)).toBe(3000);
    const provider = { ...responseError('4', 503), code: 'provider-error' } as const;
    expect(calculateRetryDelayMs(provider, 1)).toBe(4000);
  });

  it.each([
    'Sun, 06 Nov 1994 08:49:37 GMT',
    'Sunday, 06-Nov-94 08:49:37 GMT',
    'Sun Nov  6 08:49:37 1994',
  ])('reads the HTTP date %s in UTC', (header) => {
    vi.spyOn(Math, 'random').mockReturnValue(0.5);
    expect(calculateRetryDelayMs(responseError(header), 1, { nowMs })).toBe(7000);
  });

  it('resolves two-digit years relative to the current timestamp', () => {
    vi.spyOn(Math, 'random').mockReturnValue(0.5);
    const reference = Date.parse('2060-01-01T00:00:00Z');
    const future = responseError('Tuesday, 01-Jan-09 00:00:00 GMT');
    const past = responseError('Saturday, 02-Jan-10 00:00:00 GMT');
    expect(calculateRetryDelayMs(future, 1, { nowMs: reference })).toBe(
      Date.parse('2109-01-01T00:00:00Z') - reference,
    );
    expect(calculateRetryDelayMs(past, 1, { nowMs: reference })).toBe(750);
  });

  it('accepts a leap second in an HTTP date', () => {
    vi.spyOn(Math, 'random').mockReturnValue(0.5);
    expect(
      calculateRetryDelayMs(responseError('Sat, 31 Dec 2016 23:59:60 GMT'), 1, {
        nowMs: Date.parse('2016-12-31T23:59:57Z'),
      }),
    ).toBe(3000);
  });

  it.each([
    '',
    '0',
    '-5',
    '1.5',
    '3e2',
    '2, 3',
    '9007199254740992',
    '1995-01-01T00:00:00.000Z',
    'Wed, 30 Nov 1994 24:00:00 GMT',
    'Mon, 30 Feb 1995 08:49:37 GMT',
    'Sun, 06 Nov 1994 08:49:29 GMT',
    ['120'],
    120,
    undefined,
  ])('falls back to local backoff for header %o', (header) => {
    vi.spyOn(Math, 'random').mockReturnValue(0.5);
    expect(calculateRetryDelayMs(responseError(header), 1, { nowMs })).toBe(750);
  });
});
