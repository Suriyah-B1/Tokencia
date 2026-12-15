import { NodeSDK } from '@opentelemetry/sdk-node';
import { OTLPTraceExporter } from '@opentelemetry/exporter-trace-otlp-http';
import { OTLPMetricExporter } from '@opentelemetry/exporter-metrics-otlp-http';
import { PeriodicExportingMetricReader } from '@opentelemetry/sdk-metrics';
import { getNodeAutoInstrumentations } from '@opentelemetry/auto-instrumentations-node';
import * as OtelResources from '@opentelemetry/resources';

let sdk: NodeSDK | null = null;

function makeResource(attrs: Record<string, unknown>) {
  const mod: any = OtelResources;
  if (typeof mod.resourceFromAttributes === 'function') {
    return mod.resourceFromAttributes(attrs);
  }
  return new mod.Resource(attrs);
}

function isDisabled(): boolean {
  const enabled = (process.env.OTEL_ENABLED ?? '').trim().toLowerCase();
  if (enabled === 'false') return true;
  const disabled = (process.env.OTEL_SDK_DISABLED ?? '').trim().toLowerCase();
  if (disabled === 'true') return true;
  return false;
}

/**
 * Registers the OpenTelemetry NodeSDK. Idempotent — safe to call from anywhere.
 * Returns without effect if disabled by env or if no exporter endpoint is
 * configured in a non-production environment (avoids noisy "ECONNREFUSED
 * localhost:4318" spam in dev).
 */
export function startTelemetry(): void {
  if (sdk) return;
  if (isDisabled()) {
    console.log('[telemetry] disabled by env (OTEL_ENABLED=false / OTEL_SDK_DISABLED=true)');
    return;
  }

  const endpoint = process.env.OTEL_EXPORTER_OTLP_ENDPOINT;
  const isProd = process.env.NODE_ENV === 'production';
  if (!endpoint && !isProd) {
    console.log('[telemetry] OTEL_EXPORTER_OTLP_ENDPOINT not set (non-prod) — telemetry disabled');
    return;
  }

  const serviceName = process.env.OTEL_SERVICE_NAME || 'preview-runtime';
  const serviceVersion = process.env.OTEL_SERVICE_VERSION || '1.0.0';
  const base = (endpoint || 'http://localhost:4318').replace(/\/+$/, '');
  const tracesUrl =
    process.env.OTEL_EXPORTER_OTLP_TRACES_ENDPOINT || `${base}/v1/traces`;
  const metricsUrl =
    process.env.OTEL_EXPORTER_OTLP_METRICS_ENDPOINT || `${base}/v1/metrics`;

  sdk = new NodeSDK({
    resource: makeResource({
      'service.name': serviceName,
      'service.version': serviceVersion,
    }),
    traceExporter: new OTLPTraceExporter({ url: tracesUrl }),
    metricReaders: [
      new PeriodicExportingMetricReader({
        exporter: new OTLPMetricExporter({ url: metricsUrl }),
        exportIntervalMillis: 30_000,
      }),
    ],
    instrumentations: [
      getNodeAutoInstrumentations({
        '@opentelemetry/instrumentation-fs': { enabled: false },
        '@opentelemetry/instrumentation-dns': { enabled: false },
        '@opentelemetry/instrumentation-net': { enabled: false },
      }),
    ],
  });

  sdk.start();
  console.log(
    `[telemetry] started (service=${serviceName}, otlp=${base})`,
  );
}

export async function shutdownTelemetry(): Promise<void> {
  if (!sdk) return;
  try {
    await sdk.shutdown();
    console.log('[telemetry] shutdown complete');
  } catch (e: any) {
    console.error(`[telemetry] shutdown error: ${e?.message || e}`);
  }
  sdk = null;
}

// Auto-start on import — main.ts relies on this being the first import after
// dotenv, before any instrumented library (Fastify, ioredis, http) is loaded.
startTelemetry();