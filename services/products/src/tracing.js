// Tracing (OpenTelemetry). A trace is one request's journey through every
// service; each step is a "span" with a start, an end and attributes. orders
// sends a `traceparent` header when it calls us, so our spans join orders'
// trace and Grafana shows the whole request in one picture.
//
// There is always a real tracer, so every request gets a trace ID for its log
// lines. Spans are only SENT when OTEL_EXPORTER_OTLP_ENDPOINT (or
// OTEL_EXPORTER_OTLP_TRACES_ENDPOINT) is set, e.g. http://otel-lgtm:4318.

import { context, propagation, SpanKind, SpanStatusCode, trace } from '@opentelemetry/api';
import { AsyncLocalStorageContextManager } from '@opentelemetry/context-async-hooks';
import { W3CTraceContextPropagator } from '@opentelemetry/core';
import { resourceFromAttributes } from '@opentelemetry/resources';
import { BatchSpanProcessor, TracerProvider } from '@opentelemetry/sdk-trace';

// Probes run every few seconds; tracing them would bury real traffic in Tempo.
const UNTRACED_PATHS = new Set(['/healthz', '/readyz', '/metrics']);

let globalsInstalled = false;

/**
 * Process-wide setup, done once:
 *  - the context manager lets a child span (a DB query) find its parent (the
 *    request) across `await`s;
 *  - the propagator reads and writes the W3C `traceparent` header.
 */
function installGlobals() {
  if (globalsInstalled) return;
  context.setGlobalContextManager(new AsyncLocalStorageContextManager().enable());
  propagation.setGlobalPropagator(new W3CTraceContextPropagator());
  globalsInstalled = true;
}

/**
 * @param {Record<string, string | undefined>} env
 * @param {import('@opentelemetry/sdk-trace').SpanProcessor[]} [extraProcessors]  tests add an in-memory one
 */
export async function createTracerProvider(env = process.env, extraProcessors = []) {
  installGlobals();
  const spanProcessors = [...extraProcessors];
  const url = tracesUrl(env);
  if (url) {
    // Loaded only when needed: the exporter pulls in protobuf.
    const { OTLPTraceExporter } = await import('@opentelemetry/exporter-trace-otlp-proto');
    // 3.x API: processors take an options object. (Passing the exporter directly,
    // the 2.x way, gives a processor with NO exporter: no error, just no traces.)
    // The URL is passed explicitly: left alone, the exporter reads process.env
    // itself, so "whether" and "where" would come from two different places.
    spanProcessors.push(new BatchSpanProcessor({ exporter: new OTLPTraceExporter({ url }) })); // sends spans in batches, in the background
  }
  return new TracerProvider({ resource: resourceFromAttributes({ 'service.name': 'products' }), spanProcessors });
}

/** The standard OTLP variables: a traces-specific URL, or the base endpoint + /v1/traces. */
function tracesUrl(env) {
  if (env.OTEL_EXPORTER_OTLP_TRACES_ENDPOINT) return env.OTEL_EXPORTER_OTLP_TRACES_ENDPOINT;
  if (env.OTEL_EXPORTER_OTLP_ENDPOINT) return `${env.OTEL_EXPORTER_OTLP_ENDPOINT.replace(/\/$/, '')}/v1/traces`;
  return null;
}

/** A tracer that creates real trace IDs but sends nothing (the default, and for tests). */
export function localTracer() {
  installGlobals();
  return new TracerProvider().getTracer('products');
}

/**
 * Fastify hooks: start the server span in onRequest (continuing the caller's
 * trace), end it in onResponse. Adds trace_id / span_id to req.log, so every
 * log line of the request leads straight to its trace.
 */
export function traceRequests(app, tracer) {
  app.addHook('onRequest', async (req) => {
    if (UNTRACED_PATHS.has(req.url.split('?')[0])) return;
    const parent = propagation.extract(context.active(), req.headers);
    const span = tracer.startSpan(
      req.method,
      {
        kind: SpanKind.SERVER,
        attributes: { 'http.request.method': req.method, 'url.path': req.url.split('?')[0], request_id: req.id },
      },
      parent,
    );
    req.otel = { span, ctx: trace.setSpan(parent, span) };
    const { traceId, spanId } = span.spanContext();
    req.log = req.log.child({ trace_id: traceId, span_id: spanId });
  });

  app.addHook('onResponse', async (req, reply) => {
    if (!req.otel) return;
    const { span } = req.otel;
    const route = req.is404 || !req.routeOptions.url ? 'unmatched' : `${req.method} ${req.routeOptions.url}`;
    span.updateName(route);
    span.setAttributes({ 'http.route': route, 'http.response.status_code': reply.statusCode });
    if (reply.statusCode >= 500) span.setStatus({ code: SpanStatusCode.ERROR });
    span.end();
  });
}

/**
 * Runs a route handler "inside" its request's span, so spans started in it
 * (DB queries, cache calls) become its children. (Fastify has no hook that
 * wraps the handler, so routes wrap themselves with this.)
 */
export function inRequestSpan(handler) {
  return function traced(req, reply) {
    return req.otel ? context.with(req.otel.ctx, () => handler.call(this, req, reply)) : handler.call(this, req, reply);
  };
}

/** Runs `fn` in a child span of the current one; records errors on it. */
export async function childSpan(tracer, name, attributes, fn) {
  return tracer.startActiveSpan(name, { kind: SpanKind.CLIENT, attributes }, async (span) => {
    try {
      return await fn(span);
    } catch (err) {
      span.recordException(err);
      span.setStatus({ code: SpanStatusCode.ERROR, message: err.message });
      throw err;
    } finally {
      span.end();
    }
  });
}

/**
 * A pg pool whose queries are spans. Only the SQL text is recorded: it holds
 * $1-style placeholders, never the values (which can be personal data).
 */
export function tracedPool(pool, tracer) {
  return {
    query: (text, params) =>
      childSpan(tracer, `pg ${text.split(/\s+/, 1)[0]}`, { 'db.system.name': 'postgresql', 'db.query.text': text }, () =>
        pool.query(text, params),
      ),
  };
}
