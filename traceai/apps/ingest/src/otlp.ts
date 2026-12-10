import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import protobuf from 'protobufjs';
import { z } from 'zod';

export const jsonType = 'application/json';
export const protobufType = 'application/x-protobuf';
export type OtlpContentType = typeof jsonType | typeof protobufType;

const protoDirectory = fileURLToPath(new URL('../proto/', import.meta.url));
const root = new protobuf.Root();
root.resolvePath = (_origin, target) => resolve(protoDirectory, target);
root.loadSync('opentelemetry/proto/collector/trace/v1/trace_service.proto').resolveAll();
export const exportRequest = root.lookupType('opentelemetry.proto.collector.trace.v1.ExportTraceServiceRequest');
const status = new protobuf.Type('Status').add(new protobuf.Field('message', 2, 'string'));
const utf8 = new TextDecoder('utf-8', { fatal: true });

const integer = z.number().refine(Number.isInteger);
const int64 = z.union([integer, z.string().regex(/^-?\d{1,19}$/)])
  .refine((value) => BigInt(value) >= -(1n << 63n) && BigInt(value) < (1n << 63n));
const unixNano = z.union([integer, z.string().regex(/^\d{1,20}$/)])
  .refine((value) => BigInt(value) > 0n && BigInt(value) < (1n << 64n));
const uint32 = z.number().int().min(0).max(0xffffffff);

export type TraceAttribute = { key: string; value?: AttributeValue | null };
type AttributeValue = {
  stringValue?: string | null;
  boolValue?: boolean | null;
  intValue?: string | number | null;
  doubleValue?: string | number | null;
  bytesValue?: string | Uint8Array | null;
  arrayValue?: { values?: AttributeValue[] | null } | null;
  kvlistValue?: { values?: TraceAttribute[] | null } | null;
};

const anyValue: z.ZodType<AttributeValue> = z.lazy(() =>
  z.object({
    stringValue: z.string().nullish(),
    boolValue: z.boolean().nullish(),
    intValue: int64.nullish(),
    doubleValue: z.union([
      z.custom<number>((value) => typeof value === 'number'),
      z.enum(['NaN', 'Infinity', '-Infinity']),
    ]).nullish(),
    bytesValue: z.union([z.base64(), z.base64url(), z.instanceof(Uint8Array)]).nullish(),
    arrayValue: z.object({ values: z.array(anyValue).nullish() }).nullish(),
    kvlistValue: z.object({ values: attributes }).nullish(),
  }).refine((value) => Object.values(value).filter((field) => field != null).length <= 1),
);
const attributes = z.array(z.object({ key: z.string().min(1), value: anyValue.nullish() })).nullish();
const attributeFields = { attributes, droppedAttributesCount: uint32.nullish() };
const event = z.object({ ...attributeFields, name: z.string().min(1), timeUnixNano: unixNano });

function id(byteLength: number, binary: boolean, allowEmpty = false) {
  return binary
    ? z.instanceof(Uint8Array).refine((value) =>
        (allowEmpty && value.length === 0) ||
        (value.length === byteLength && value.some((byte) => byte !== 0)),
      )
    : z.string().refine((value) =>
        (allowEmpty && value === '') ||
        (value.length === byteLength * 2 && /^[a-f\d]+$/i.test(value) && /[^0]/.test(value)),
      );
}

function traceBatch(binary: boolean) {
  const traceId = id(16, binary);
  const spanId = id(8, binary);
  const linkedSpan = z.object({
    ...attributeFields,
    traceId,
    spanId,
    traceState: z.string().nullish(),
    flags: uint32.nullish(),
  });
  const span = linkedSpan.extend({
    parentSpanId: id(8, binary, true).nullish(),
    name: z.string().min(1),
    kind: z.int32().nullish(),
    startTimeUnixNano: unixNano,
    endTimeUnixNano: unixNano,
    events: z.array(event).nullish(),
    droppedEventsCount: uint32.nullish(),
    links: z.array(linkedSpan).nullish(),
    droppedLinksCount: uint32.nullish(),
    status: z.object({ code: z.int32().nullish(), message: z.string().nullish() }).nullish(),
  }).refine(({ startTimeUnixNano, endTimeUnixNano }) =>
    BigInt(endTimeUnixNano) >= BigInt(startTimeUnixNano),
  );

  const scopeSpans = z.object({
    scope: z.object({
      ...attributeFields,
      name: z.string().nullish(),
      version: z.string().nullish(),
    }).nullish(),
    schemaUrl: z.string().nullish(),
    spans: z.array(span).nullish(),
  });
  return z.object({
    resourceSpans: z.array(z.object({
      resource: z.object(attributeFields).nullish(),
      scopeSpans: z.array(scopeSpans).nullish(),
      schemaUrl: z.string().nullish(),
    })).nullish(),
  });
}

const jsonBatch = traceBatch(false);
const protobufBatch = traceBatch(true);
export type TraceBatch = z.infer<typeof jsonBatch>;

export function parseTraceBatch(contentType: OtlpContentType, input: Buffer): TraceBatch | undefined {
  if (contentType === protobufType) {
    const decoded = exportRequest.toObject(exportRequest.decode(input), { longs: String });
    return protobufBatch.safeParse(decoded).data;
  }
  const decoded: unknown = JSON.parse(utf8.decode(input));
  return jsonBatch.safeParse(decoded).data;
}

export function encodeOtlpError(message: string) {
  return Buffer.from(status.encode({ message }).finish());
}
