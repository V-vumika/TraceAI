import { z } from 'zod';

const failure = z.object({
  code: z.string().nullish(),
  message: z.string().nullish(),
  details: z.unknown().optional(),
});
const metadata = z.object({ status: z.unknown().optional(), reason: z.unknown().optional() });
const legacyStatus = /\bHTTP\s+([1-5]\d\d)\b|^HTTP request failed \(([1-5]\d\d)\)/i;
const invalidJson = /\b(?:invalid|malformed|not valid) JSON\b/i;

export function runErrorHint(error: unknown) {
  const parsed = failure.safeParse(typeof error === 'string' ? { message: error } : error);
  if (!parsed.success) return;
  const { code, message, details } = parsed.data;
  const { status, reason } = metadata.safeParse(details).data ?? {};
  const text = message ?? '';
  const match = legacyStatus.exec(text);
  const httpStatus = typeof status === 'number' ? status : Number(match?.[1] ?? match?.[2]);
  const provider = code === 'provider-error';

  switch (httpStatus) {
    case 401:
      return {
        title: 'Credentials rejected',
        action: provider
          ? 'Check that the model node uses a valid API key for the selected provider.'
          : 'Check the request’s authentication header and confirm that the credential is current.',
      };
    case 429:
      return {
        title: 'Request limit reached',
        action: 'Wait before trying again. If this keeps happening, reduce how often the service is called or check its request limit.',
      };
    case 408:
    case 504:
      return {
        title: 'The service timed out',
        action: 'Check the service’s availability and response time. If requests stay slow, try sending less data.',
      };
  }

  if (/^workflow timed out\.?$/i.test(text)) {
    return {
      title: 'The run reached its time limit',
      action: 'Check which steps took the longest. Review the run’s overall time limit if the work normally takes longer.',
    };
  }
  if (code === 'timeout' || /^(?:the node|(?:the )?request) timed out\.?$/i.test(text)) {
    return {
      title: 'The step ran out of time',
      action: 'Check for slow calls or loops. Review the node’s timeout setting if the work normally takes longer.',
    };
  }
  if (code === 'invalid-config' && text === 'HTTP headers must be a JSON object with valid string values.') {
    return {
      title: 'Check the HTTP headers',
      action: 'Use a JSON object with double-quoted header names and string values. Check that the headers are supported.',
    };
  }
  if (reason === 'invalid-json' || invalidJson.test(text)) {
    return {
      title: 'Invalid JSON',
      action: provider
        ? 'Check the model provider’s response format and service status.'
        : 'Check the value being parsed for double quotes, matching brackets, and trailing commas. For an HTTP response, also check its Content-Type.',
    };
  }
  return undefined;
}
