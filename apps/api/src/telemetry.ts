import { context, diag, propagation, trace } from '@opentelemetry/api';
import type { BatchSpanProcessorOptions, Sampler, SpanLimits } from '@opentelemetry/sdk-trace';
import { disableTracing, enableTracing } from '@syntra/connectors';

/**
 * Optional OpenTelemetry tracing (backlog #55).
 *
 * OFF unless `OTEL_EXPORTER_OTLP_ENDPOINT` is set, and off when
 * `OTEL_SDK_DISABLED=true` whatever else is. Off means: the SDK packages are
 * never imported (the `import()`s below are dynamic for exactly that reason),
 * no provider is registered, `@opentelemetry/api` stays a no-op, and every
 * `withSpan`/`traceConnector`/`traceFetch` call site checks one boolean and
 * calls straight through. The always-on correlation id is independent of all
 * of this.
 *
 * On means: a `TracerProvider` with the AsyncLocalStorage context manager
 * and W3C trace-context + baggage propagation, a batching OTLP/HTTP exporter,
 * and spans for
 *
 *  - every HTTP request (`plugins/tracing.ts`: method, route pattern,
 *    status, tenant id);
 *  - every pg-boss job, parented on the request or job that enqueued it
 *    through the payload's `_syntraTrace` carrier (`jobs/scheduler.ts`), so
 *    an HR import, the provisioning run it causes and that run's connector
 *    calls are one trace;
 *  - every connector operation (`connector.<family>.<method>`) and every
 *    outbound HTTP request made through `guardedFetch` (method, host, status);
 *  - optionally, every Prisma operation (`SYNTRA_OTEL_DATABASE=true`), which
 *    is off by default because it multiplies span volume many times over.
 *    Prisma's spans carry the parameterised SQL, never parameter values.
 *
 * The standard exporter variables are honoured as the OpenTelemetry
 * specification defines them -- `OTEL_EXPORTER_OTLP_HEADERS` for a vendor's
 * API key, `OTEL_EXPORTER_OTLP_TRACES_ENDPOINT` to override the path,
 * `OTEL_TRACES_SAMPLER`/`OTEL_TRACES_SAMPLER_ARG` for sampling,
 * `OTEL_SERVICE_NAME` and `OTEL_RESOURCE_ATTRIBUTES` for identity.
 *
 * `@opentelemetry/sdk-trace` 3.x takes options only and reads no environment
 * variables, so `sdkOptionsFromEnv` below reads the ones `sdk-trace-node` 2.x
 * read: `OTEL_TRACES_SAMPLER`/`_ARG`, the `OTEL_SPAN_*`/`OTEL_ATTRIBUTE_*`
 * limits and `OTEL_BSP_*`. The exporter and the resource detectors still read
 * their own.
 *
 * Must run BEFORE `buildApp`: the HTTP hooks decide at registration whether
 * to install their span handling, and Prisma instrumentation has to be in
 * place before the first query.
 */
export interface Telemetry {
  enabled: boolean;
  /** Flush buffered spans and stop exporting. Safe to call when disabled. */
  shutdown(): Promise<void>;
}

const DISABLED: Telemetry = { enabled: false, shutdown: async () => undefined };

export function tracingConfigured(env: NodeJS.ProcessEnv): boolean {
  const endpoint = env.OTEL_EXPORTER_OTLP_ENDPOINT?.trim();
  if (!endpoint) return false;
  return env.OTEL_SDK_DISABLED?.trim().toLowerCase() !== 'true';
}

export async function startTelemetry(
  env: NodeJS.ProcessEnv,
  options: { version: string; log?: (message: string) => void } = { version: 'unknown' },
): Promise<Telemetry> {
  if (!tracingConfigured(env)) return DISABLED;

  const [sdk, { AsyncLocalStorageContextManager }, core, { OTLPTraceExporter }, resources] = await Promise.all([
    import('@opentelemetry/sdk-trace'),
    import('@opentelemetry/context-async-hooks'),
    import('@opentelemetry/core'),
    import('@opentelemetry/exporter-trace-otlp-http'),
    import('@opentelemetry/resources'),
  ]);

  // `serviceNameEnvDetector` runs after `resourceAttributesEnvDetector`, so
  // `OTEL_SERVICE_NAME` wins over a `service.name` in
  // `OTEL_RESOURCE_ATTRIBUTES`, as with the 2.x `envDetector` they replace.
  const resource = resources
    .resourceFromAttributes({
      'service.name': env.OTEL_SERVICE_NAME?.trim() || 'syntra-api',
      'service.version': options.version,
    })
    .merge(
      resources.detectResources({
        detectors: [resources.resourceAttributesEnvDetector, resources.serviceNameEnvDetector],
      }),
    );

  const { sampler, spanLimits, batch } = sdkOptionsFromEnv(env, sdk);
  const provider = new sdk.TracerProvider({
    resource,
    sampler,
    spanLimits,
    spanProcessors: [new sdk.BatchSpanProcessor({ exporter: new OTLPTraceExporter(), ...batch })],
  });
  // What `NodeTracerProvider.register()` did in 2.x: the global tracer
  // provider, the AsyncLocalStorage context manager (spans nest across
  // awaits) and the W3C trace-context + baggage propagators.
  trace.setGlobalTracerProvider(provider);
  context.setGlobalContextManager(new AsyncLocalStorageContextManager().enable());
  propagation.setGlobalPropagator(
    new core.CompositePropagator({
      propagators: [new core.W3CTraceContextPropagator(), new core.W3CBaggagePropagator()],
    }),
  );

  if (env.SYNTRA_OTEL_DATABASE?.trim().toLowerCase() === 'true') {
    // Constructed AFTER the provider is registered: the instrumentation picks
    // up the global provider when it enables itself, which its constructor does.
    const { PrismaInstrumentation } = await import('@prisma/instrumentation');
    new PrismaInstrumentation();
  }

  enableTracing();

  // Only the host: the endpoint URL may carry a token in its path or query,
  // and the headers variable certainly does.
  let host = 'the configured endpoint';
  try {
    host = new URL(env.OTEL_EXPORTER_OTLP_ENDPOINT!.trim()).host;
  } catch {
    // An unparseable endpoint is the exporter's to report.
  }
  options.log?.(`OpenTelemetry tracing enabled; exporting OTLP/HTTP to ${host}`);

  return {
    enabled: true,
    async shutdown() {
      disableTracing();
      await provider.shutdown();
    },
  };
}

type Samplers = Pick<
  typeof import('@opentelemetry/sdk-trace'),
  'AlwaysOffSampler' | 'AlwaysOnSampler' | 'ParentBasedSampler' | 'TraceIdRatioBasedSampler'
>;

/**
 * The SDK settings `@opentelemetry/sdk-trace-node` 2.x read from the
 * environment and `@opentelemetry/sdk-trace` 3.x does not: same variables,
 * same defaults, same fallbacks. Takes the SDK module so that this file never
 * imports it while tracing is off.
 */
export function sdkOptionsFromEnv(
  env: NodeJS.ProcessEnv,
  sdk: Samplers,
): { sampler: Sampler; spanLimits: SpanLimits; batch: Omit<BatchSpanProcessorOptions, 'exporter'> } {
  const number = (name: string) => numberFromEnv(env, name);
  const spanLimits: SpanLimits = {
    attributeCountLimit: number('OTEL_SPAN_ATTRIBUTE_COUNT_LIMIT') ?? number('OTEL_ATTRIBUTE_COUNT_LIMIT') ?? 128,
    attributeValueLengthLimit:
      number('OTEL_SPAN_ATTRIBUTE_VALUE_LENGTH_LIMIT') ?? number('OTEL_ATTRIBUTE_VALUE_LENGTH_LIMIT') ?? Infinity,
    linkCountLimit: number('OTEL_SPAN_LINK_COUNT_LIMIT') ?? 128,
    eventCountLimit: number('OTEL_SPAN_EVENT_COUNT_LIMIT') ?? 128,
    attributePerEventCountLimit: number('OTEL_SPAN_ATTRIBUTE_PER_EVENT_COUNT_LIMIT') ?? 128,
    attributePerLinkCountLimit: number('OTEL_SPAN_ATTRIBUTE_PER_LINK_COUNT_LIMIT') ?? 128,
  };

  // Unset variables are left out, so the processor's own defaults apply.
  const batch: Omit<BatchSpanProcessorOptions, 'exporter'> = {};
  const batchEnv = [
    ['maxExportBatchSize', 'OTEL_BSP_MAX_EXPORT_BATCH_SIZE'],
    ['maxQueueSize', 'OTEL_BSP_MAX_QUEUE_SIZE'],
    ['scheduledDelayMillis', 'OTEL_BSP_SCHEDULE_DELAY'],
    ['exportTimeoutMillis', 'OTEL_BSP_EXPORT_TIMEOUT'],
  ] as const;
  for (const [option, name] of batchEnv) {
    const value = number(name);
    if (value !== undefined) batch[option] = value;
  }

  return { sampler: samplerFromEnv(env, sdk), spanLimits, batch };
}

const DEFAULT_SAMPLER = 'parentbased_always_on';

function samplerFromEnv(env: NodeJS.ProcessEnv, sdk: Samplers): Sampler {
  const name = env.OTEL_TRACES_SAMPLER?.trim() || DEFAULT_SAMPLER;
  const ratio = (): number => {
    const value = numberFromEnv(env, 'OTEL_TRACES_SAMPLER_ARG');
    if (value === undefined) {
      diag.error('OTEL_TRACES_SAMPLER_ARG is not set: sampling ratio 1 used.');
      return 1;
    }
    if (value < 0 || value > 1) {
      diag.error(`OTEL_TRACES_SAMPLER_ARG ${value} is outside 0 to 1: sampling ratio 1 used.`);
      return 1;
    }
    return value;
  };
  switch (name) {
    case 'always_on':
      return new sdk.AlwaysOnSampler();
    case 'always_off':
      return new sdk.AlwaysOffSampler();
    case 'parentbased_always_on':
      return new sdk.ParentBasedSampler({ root: new sdk.AlwaysOnSampler() });
    case 'parentbased_always_off':
      return new sdk.ParentBasedSampler({ root: new sdk.AlwaysOffSampler() });
    case 'traceidratio':
      return new sdk.TraceIdRatioBasedSampler(ratio());
    case 'parentbased_traceidratio':
      return new sdk.ParentBasedSampler({ root: new sdk.TraceIdRatioBasedSampler(ratio()) });
    default:
      diag.error(`OTEL_TRACES_SAMPLER "${name}" is not a sampler: ${DEFAULT_SAMPLER} used.`);
      return new sdk.ParentBasedSampler({ root: new sdk.AlwaysOnSampler() });
  }
}

/** As `getNumberFromEnv` in `@opentelemetry/core`: blank or not a number is unset. */
function numberFromEnv(env: NodeJS.ProcessEnv, name: string): number | undefined {
  const raw = env[name]?.trim();
  if (!raw) return undefined;
  const value = Number(raw);
  if (Number.isNaN(value)) {
    diag.warn(`${name} "${raw}" is not a number: ignored.`);
    return undefined;
  }
  return value;
}
