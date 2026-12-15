import {
  trace,
  metrics,
  SpanKind,
  SpanStatusCode,
  type Span,
  type Counter,
  type Histogram,
} from '@opentelemetry/api';

const LIBRARY_NAME = 'tokencia.preview-runtime';

export const tracer = trace.getTracer(LIBRARY_NAME);
const meter = metrics.getMeter(LIBRARY_NAME);

// ── Business metrics (all low-cardinality labels) ─────────────────────────
export const validationRuns: Counter = meter.createCounter('validation.runs', {
  description: 'Number of validation runs',
});
export const validationDurationMs: Histogram = meter.createHistogram('validation.duration_ms', {
  description: 'Validation duration',
  unit: 'ms',
});
export const validationDiagnostics: Counter = meter.createCounter('validation.diagnostics', {
  description: 'Total diagnostics emitted across validation runs',
});

export const repairRuns: Counter = meter.createCounter('repair.runs', {
  description: 'Number of repair loops executed',
});
export const repairAttempts: Histogram = meter.createHistogram('repair.attempts', {
  description: 'Number of attempts per repair loop',
});
export const repairDurationMs: Histogram = meter.createHistogram('repair.duration_ms', {
  description: 'Repair loop duration',
  unit: 'ms',
});
export const repairRollbacks: Counter = meter.createCounter('repair.rollbacks', {
  description: 'Number of repair runs that rolled back',
});

export const previewGateDecisions: Counter = meter.createCounter('preview_gate.decisions', {
  description: 'Preview gate decisions by status',
});

/**
 * Wrap an async fn in an OTel span. Records exceptions and sets span status.
 * When the OTel SDK is not started (dev, tests), the API is a no-op and this
 * still returns fn()'s result / rethrows its error.
 */
export async function withSpan<T>(
  name: string,
  attrs: Record<string, string | number | boolean | undefined>,
  fn: (span: Span) => Promise<T>,
): Promise<T> {
  const clean: Record<string, string | number | boolean> = {};
  for (const [k, v] of Object.entries(attrs)) {
    if (v !== undefined) clean[k] = v;
  }
  return tracer.startActiveSpan(
    name,
    { kind: SpanKind.INTERNAL, attributes: clean },
    async (span) => {
      try {
        const result = await fn(span);
        span.setStatus({ code: SpanStatusCode.OK });
        return result;
      } catch (e: any) {
        span.recordException(e);
        span.setStatus({
          code: SpanStatusCode.ERROR,
          message: String(e?.message || e).slice(0, 200),
        });
        throw e;
      } finally {
        span.end();
      }
    },
  );
}