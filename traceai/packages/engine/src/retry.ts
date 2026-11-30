import type { StepError } from './types';

type RetryDelayOptions = {
  baseDelayMs?: number;
  maxDelayMs?: number;
  nowMs?: number;
};

const months = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
const weekdays = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];
const httpDatePatterns = [
  /^(?<weekday>[A-Z][a-z]{2}), (?<day>\d{2}) (?<month>[A-Z][a-z]{2}) (?<year>\d{4}) (?<time>\d{2}:\d{2}:\d{2}) GMT$/,
  /^(?<weekday>Sunday|Monday|Tuesday|Wednesday|Thursday|Friday|Saturday), (?<day>\d{2})-(?<month>[A-Z][a-z]{2})-(?<year>\d{2}) (?<time>\d{2}:\d{2}:\d{2}) GMT$/,
  /^(?<weekday>[A-Z][a-z]{2}) (?<month>[A-Z][a-z]{2}) (?<day>\d{2}| \d) (?<time>\d{2}:\d{2}:\d{2}) (?<year>\d{4})$/,
];

function parseHttpDate(value: string, now: Date): number | undefined {
  for (const pattern of httpDatePatterns) {
    const { weekday, day, month, year, time } = pattern.exec(value)?.groups ?? {};
    if (!weekday || !day || !month || !year || !time) continue;

    const monthNumber = months.indexOf(month) + 1;
    if (monthNumber === 0) return;
    const monthDay = `${String(monthNumber).padStart(2, '0')}-${day.trim().padStart(2, '0')}`;
    let fullYear = Number(year);
    if (year.length === 2) {
      // RFC 9110 resolves a two-digit year no more than 50 years into the future.
      const latestYear = now.getUTCFullYear() + 50;
      fullYear += Math.floor(latestYear / 100) * 100;
      const currentMonthDayAndTime = now.toISOString().slice(-19, -5);
      if (
        fullYear > latestYear ||
        (fullYear === latestYear && `${monthDay}T${time}` > currentMonthDayAndTime)
      ) {
        fullYear -= 100;
      }
    }
    if (fullYear < 0 || fullYear > 9999) return;

    const leapSecond = time === '23:59:60';
    const iso = `${String(fullYear).padStart(4, '0')}-${monthDay}T${leapSecond ? '23:59:59' : time}.000Z`;
    const parsed = new Date(iso);
    if (!Number.isFinite(parsed.getTime())) return;
    if (parsed.toISOString() !== iso || weekdays[parsed.getUTCDay()] !== weekday.slice(0, 3))
      return;
    return parsed.getTime() + (leapSecond ? 1000 : 0);
  }
  return undefined;
}

function retryAfterDelayMs({ code, details }: StepError, now: Date): number {
  if (code !== 'http-error' && code !== 'provider-error') return 0;
  if (!details || typeof details !== 'object' || !('retryAfter' in details)) return 0;
  if (typeof details.retryAfter !== 'string') return 0;

  const header = details.retryAfter.trim();
  if (/^\d+$/.test(header)) {
    const delayMs = Number(header) * 1000;
    return Number.isSafeInteger(delayMs) ? delayMs : 0;
  }

  const timestamp = parseHttpDate(header, now);
  return timestamp === undefined ? 0 : Math.max(0, timestamp - now.getTime());
}

/** Calculate the delay after a failed, one-based attempt. The caller checks the retry budget. */
export function calculateRetryDelayMs(
  error: StepError,
  attempt: number,
  { baseDelayMs = 1_000, maxDelayMs = 30_000, nowMs = Date.now() }: RetryDelayOptions = {},
): number | undefined {
  if (!error.retryable) return;
  if (!Number.isSafeInteger(attempt) || attempt < 1) {
    throw new RangeError('The failed attempt must be a positive integer.');
  }
  if (![baseDelayMs, maxDelayMs].every((value) => Number.isSafeInteger(value) && value > 0)) {
    throw new RangeError('Backoff delays must be positive integers in milliseconds.');
  }
  const now = new Date(nowMs);
  if (!Number.isFinite(now.getTime())) throw new RangeError('The current timestamp must be valid.');

  const cappedDelay = Math.min(maxDelayMs, baseDelayMs * 2 ** (attempt - 1));
  // Use the upper half so the delay stays positive and retains jitter at the cap.
  const jitteredDelay = Math.ceil(cappedDelay * (0.5 + Math.random() * 0.5));
  return Math.max(jitteredDelay, retryAfterDelayMs(error, now));
}
