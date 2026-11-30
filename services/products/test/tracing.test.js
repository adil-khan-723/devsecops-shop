// Tracing: spans are captured in memory (InMemorySpanExporter) and inspected.

import assert from 'node:assert/strict';
import http from 'node:http';
import { describe, it } from 'node:test';
import { SpanKind, SpanStatusCode } from '@opentelemetry/api';
import { InMemorySpanExporter, SimpleSpanProcessor } from '@opentelemetry/sdk-trace';
import { buildApp } from '../src/app.js';
import { createTracerProvider } from '../src/tracing.js';
import { fakePool, fakeRedis, logCapture, settle, testConfig } from './helpers.js';

const ROW = { id: 'kb-01', name: 'Mechanical Keyboard', description: '', price_cents: '8999', currency: 'USD' };
const TRACE_ID = '4bf92f3577b34da6a3ce929d0e0e4736';
const PARENT = '00f067aa0ba902b7';

async function setup({ handler = () => ({ rows: [ROW] }), redis = fakeRedis() } = {}) {
  const exporter = new InMemorySpanExporter();
  const provider = await createTracerProvider({}, [new SimpleSpanProcessor({ exporter })]);
  const logs = logCapture();
  const app = buildApp({
    config: testConfig(),
    pool: fakePool(handler),
    redis,
    state: { ready: true },
    logStream: logs.stream,
    tracer: provider.getTracer('products'),
  });
  const spans = async () => {
    await settle();
    return exporter.getFinishedSpans();
  };
  return { app, spans, logs };
}

const byName = (spans, name) => spans.filter((s) => s.name === name);
const hex = (id) => id; // span IDs are already lowercase hex strings

describe('server spans', () => {
  it('one per request, named after the route, continuing the caller\'s trace', async () => {
    const { app, spans } = await setup();
    await app.inject({ url: '/api/products/kb-01', headers: { traceparent: `00-${TRACE_ID}-${PARENT}-01`, 'x-request-id': 'oggy-t1' } });

    const [server] = byName(await spans(), 'GET /api/products/:id');
    assert.ok(server, 'server span exists');
    assert.equal(server.kind, SpanKind.SERVER);
    assert.equal(server.spanContext().traceId, TRACE_ID, 'same trace as the caller');
    assert.equal(hex(server.parentSpanContext?.spanId), PARENT, "the caller's span is the parent");
    assert.equal(server.attributes['request_id'], 'oggy-t1');
    assert.equal(server.attributes['http.route'], 'GET /api/products/:id');
    assert.equal(server.attributes['http.response.status_code'], 200);
  });

  it('starts a new trace when the caller sends none', async () => {
    const { app, spans } = await setup();
    await app.inject('/api/products');
    const [server] = byName(await spans(), 'GET /api/products');
    assert.match(server.spanContext().traceId, /^[0-9a-f]{32}$/);
    assert.notEqual(server.spanContext().traceId, '0'.repeat(32));
  });

  it('marks 5xx answers as errors', async () => {
    const { app, spans } = await setup({
      handler: () => {
        throw new Error('db down');
      },
    });
    await app.inject('/api/products');
    const [server] = byName(await spans(), 'GET /api/products');
    assert.equal(server.status.code, SpanStatusCode.ERROR);
  });

  it('does not trace probes', async () => {
    const { app, spans } = await setup();
    for (const url of ['/healthz', '/readyz', '/metrics']) await app.inject(url);
    assert.deepEqual(await spans(), []);
  });

  it('puts trace_id and span_id on every log line of the request', async () => {
    const { app, spans, logs } = await setup();
    await app.inject({ url: '/api/nope', headers: { traceparent: `00-${TRACE_ID}-${PARENT}-01` } });
    const [line] = logs.find('request');
    assert.equal(line.trace_id, TRACE_ID);
    const [server] = await spans();
    assert.equal(line.span_id, server.spanContext().spanId);
  });
});

describe('child spans', () => {
  it('a cache miss shows redis GET, pg SELECT and redis SET under the request', async () => {
    const { app, spans } = await setup();
    await app.inject('/api/products/kb-01');
    const all = await spans();
    const [server] = byName(all, 'GET /api/products/:id');
    for (const name of ['redis GET', 'pg SELECT', 'redis SET']) {
      const [child] = byName(all, name);
      assert.ok(child, `${name} span exists`);
      assert.equal(child.kind, SpanKind.CLIENT);
      assert.equal(child.spanContext().traceId, server.spanContext().traceId);
      assert.equal(child.parentSpanContext?.spanId, server.spanContext().spanId, `${name} is a child of the request`);
    }
  });

  it('a cache hit shows only redis GET (no database)', async () => {
    const { app, spans } = await setup();
    await app.inject('/api/products/kb-01');
    await settle();
    await app.inject({ url: '/api/products/kb-01', headers: { traceparent: `00-${TRACE_ID}-${PARENT}-01` } });
    const second = (await spans()).filter((s) => s.spanContext().traceId === TRACE_ID).map((s) => s.name);
    assert.deepEqual(second.sort(), ['GET /api/products/:id', 'redis GET']);
  });

  it('records the SQL text (placeholders) but never the values', async () => {
    const { app, spans } = await setup();
    await app.inject("/api/products?q=secret-o'brien");
    const [query] = byName(await spans(), 'pg SELECT');
    assert.match(query.attributes['db.query.text'], /ILIKE \$1/);
    assert.doesNotMatch(JSON.stringify(query.attributes), /secret|brien/);
  });

  it('a failed query is an error span with the exception', async () => {
    const { app, spans } = await setup({
      handler: () => {
        throw new Error('relation "products" does not exist');
      },
    });
    await app.inject('/api/products?q=x');
    const [query] = byName(await spans(), 'pg SELECT');
    assert.equal(query.status.code, SpanStatusCode.ERROR);
    assert.equal(query.events[0].name, 'exception');
  });
});

describe('exporting', () => {
  it('with OTEL_EXPORTER_OTLP_ENDPOINT set, spans really arrive at the collector', async () => {
    // A stand-in OpenTelemetry collector: records what is POSTed to it.
    const received = [];
    const collector = http.createServer((req, res) => {
      let size = 0;
      req.on('data', (c) => (size += c.length));
      req.on('end', () => {
        received.push({ method: req.method, url: req.url, type: req.headers['content-type'], size });
        res.writeHead(200, { 'content-type': 'application/x-protobuf' }).end();
      });
    });
    await new Promise((r) => collector.listen(0, '127.0.0.1', r));
    try {
      const provider = await createTracerProvider({ OTEL_EXPORTER_OTLP_ENDPOINT: `http://127.0.0.1:${collector.address().port}` });
      provider.getTracer('products').startSpan('test span').end();
      await provider.shutdown(); // flushes the batch
      assert.equal(received.length, 1, 'one batch was sent');
      assert.deepEqual([received[0].method, received[0].url, received[0].type], ['POST', '/v1/traces', 'application/x-protobuf']);
      assert.ok(received[0].size > 0);
    } finally {
      await new Promise((r) => collector.close(r));
    }
  });

  it('shutting down with no collector listening does not hang', async () => {
    const provider = await createTracerProvider({ OTEL_EXPORTER_OTLP_ENDPOINT: 'http://127.0.0.1:1' });
    provider.getTracer('products').startSpan('test').end();
    const started = Date.now();
    await provider.shutdown().catch(() => {});
    assert.ok(Date.now() - started < 15_000);
  });
});
