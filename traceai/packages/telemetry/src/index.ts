import { OTLPTraceExporter } from '@opentelemetry/exporter-trace-otlp-proto';
import { NodeSDK } from '@opentelemetry/sdk-node';
import { workflowIdGenerator } from './spans';

export function startTelemetry(serviceName: string): (() => Promise<void>) | undefined {
  const endpoint = process.env.OTEL_EXPORTER_OTLP_TRACES_ENDPOINT?.trim()
    || process.env.OTEL_EXPORTER_OTLP_ENDPOINT?.trim();
  if (!endpoint || process.env.OTEL_SDK_DISABLED?.trim().toLowerCase() === 'true') {
    return undefined;
  }

  try {
    const url = new URL(endpoint);
    if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password) {
      throw new Error('Invalid OTLP/HTTP endpoint.');
    }
    const token = process.env.INGEST_INTERNAL_TOKEN?.trim();
    const sdk = new NodeSDK({
      serviceName: process.env.OTEL_SERVICE_NAME?.trim() || serviceName,
      idGenerator: workflowIdGenerator,
      autoDetectResources: false,
      // Supplying a trace exporter lets the SDK batch spans using the OTEL_BSP settings.
      traceExporter: new OTLPTraceExporter({
        timeoutMillis: 3000,
        ...(token && { headers: { Authorization: `Bearer ${token}` } }),
      }),
      metricReaders: [],
      logRecordProcessors: [],
    });
    sdk.start();

    let stopping: Promise<void> | undefined;
    return () => (stopping ??= sdk.shutdown().catch(() => {
      console.warn('Trace export could not finish during shutdown.');
    }));
  } catch {
    console.warn('Trace export could not start. Check the OpenTelemetry configuration.');
    return undefined;
  }
}
