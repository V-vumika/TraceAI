import { RE2JS } from 're2js';
import { z } from 'zod';
import type { TraceAttribute, TraceBatch } from './otlp';

const replacement = '[REDACTED]';
const builtInPatterns = {
  email: /[a-z\d.!#$%&'*+/=?^_{|}~\x60-]{1,64}@[a-z\d-]{1,63}(?:\.[a-z\d-]{1,63}){0,8}\.[a-z]{2,63}\b/gi,
  phone: /(?<![\w+])(?:(?:\+\d{1,3}[ .-]?|1[ .-]?)?(?:\(\d{3}\)[ .-]?|\d{3}[ .-]?)\d{3}[ .-]?\d{4}|\+\d(?:[ .-]?\d){6,14})(?!\w|[.-]\d)/g,
  card: /(?<![\w+])(?<!\d[ -])\d(?:[ -]?\d){12,18}(?!\w|[ -]?\d)/g,
};

const rulesSchema = z.strictObject({
  email: z.boolean().default(true),
  phone: z.boolean().default(true),
  card: z.boolean().default(true),
  patterns: z.array(z.string().min(1).max(256)).max(16).default([]),
});
type TextRedactor = (text: string) => string;

export function createPiiRedactor(config?: string): TextRedactor {
  let rules: z.infer<typeof rulesSchema>;
  try {
    rules = rulesSchema.parse(config?.trim() ? JSON.parse(config) : {});
  } catch {
    throw new Error('INGEST_REDACTION_RULES must be a JSON object with email, phone, card, or patterns settings.');
  }
  const builtIn = [
    rules.email && builtInPatterns.email,
    rules.phone && builtInPatterns.phone,
    rules.card && builtInPatterns.card,
  ].filter((pattern) => pattern !== false);
  const custom = rules.patterns.map((pattern, index) => {
    try {
      return RE2JS.compile(pattern);
    } catch {
      throw new Error('Invalid RE2 pattern at position ' + (index + 1) + ' in INGEST_REDACTION_RULES.');
    }
  });

  return (text) => {
    let mask: Uint8Array | undefined;
    const mark = (matches: Iterable<RegExpMatchArray>) => {
      for (const match of matches) {
        if (!match[0] || match.index === undefined) continue;
        mask ??= new Uint8Array(text.length);
        mask.fill(1, match.index, match.index + match[0].length);
      }
    };
    // Match against the original text so overlapping rules mask the whole value.
    for (const pattern of builtIn) mark(text.matchAll(pattern));
    for (const pattern of custom) mark(pattern.matchAll(text));
    if (!mask) return text;

    const parts: string[] = [];
    let cursor = 0;
    let start = mask.indexOf(1);
    while (start !== -1) {
      parts.push(text.slice(cursor, start), replacement);
      const end = mask.indexOf(0, start);
      cursor = end === -1 ? text.length : end;
      start = mask.indexOf(1, cursor);
    }
    parts.push(text.slice(cursor));
    return parts.join('');
  };
}

function redactValue(value: TraceAttribute['value'], redact: TextRedactor) {
  if (!value) return;
  if (typeof value.stringValue === 'string') value.stringValue = redact(value.stringValue);
  for (const item of value.arrayValue?.values ?? []) redactValue(item, redact);
  redactAttributes(value.kvlistValue?.values, redact);
}

function redactAttributes(attributes: TraceAttribute[] | null | undefined, redact: TextRedactor) {
  if (!attributes) return;
  let reservedKeys: Set<string> | undefined;
  let suffix = 0;
  for (const attribute of attributes) {
    const maskedKey = redact(attribute.key);
    if (maskedKey !== attribute.key) {
      const reserved = (reservedKeys ??= new Set(attributes.map(({ key }) => key)));
      let key = maskedKey;
      while (reserved.has(key)) key = maskedKey + '#' + ++suffix;
      reserved.add(key);
      attribute.key = key;
    }
    redactValue(attribute.value, redact);
  }
}

export function redactTraceBatch(batch: TraceBatch, redact: TextRedactor) {
  for (const resource of batch.resourceSpans ?? []) {
    redactAttributes(resource.resource?.attributes, redact);
    for (const group of resource.scopeSpans ?? []) {
      if (typeof group.scope?.name === 'string') group.scope.name = redact(group.scope.name);
      if (typeof group.scope?.version === 'string') group.scope.version = redact(group.scope.version);
      redactAttributes(group.scope?.attributes, redact);
      for (const span of group.spans ?? []) {
        span.name = redact(span.name);
        if (typeof span.status?.message === 'string') span.status.message = redact(span.status.message);
        redactAttributes(span.attributes, redact);
        for (const event of span.events ?? []) {
          event.name = redact(event.name);
          redactAttributes(event.attributes, redact);
        }
        for (const link of span.links ?? []) redactAttributes(link.attributes, redact);
      }
    }
  }
}
