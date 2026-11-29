// Tests for the shared behaviour, using app.inject(): Fastify runs the whole
// request pipeline (hooks, validation, error handler) without opening a port.

import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { buildApp } from '../src/app.js';
import { fakePool, logCapture, testConfig } from './helpers.js';

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;

function setup({ env = {}, ready = true, pool = fakePool(), readinessTimeoutMs } = {}) {
  const logs = logCapture();
  const state = { ready };
  const app = buildApp({ config: testConfig(env), pool, state, logStream: logs.stream, readinessTimeoutMs });
  return { app, logs, state, pool };
}

describe('health routes', () => {
  it('GET /healthz is always ok', async () => {
    const { app } = setup({ ready: false });
    const res = await app.inject('/healthz');
    assert.equal(res.statusCode, 200);
    assert.deepEqual(res.json(), { status: 'ok' });
  });

  it('GET /readyz follows the readiness flag', async () => {
    const { app, state } = setup({ ready: false });
    let res = await app.inject('/readyz');
    assert.equal(res.statusCode, 503);
    assert.deepEqual(res.json(), { status: 'not_ready' });

    state.ready = true;
    res = await app.inject('/readyz');
    assert.equal(res.statusCode, 200);
    assert.deepEqual(res.json(), { status: 'ok' });
  });

  it('GET /readyz checks the database with SELECT 1', async () => {
    const { app, pool } = setup();
    await app.inject('/readyz');
    assert.deepEqual(pool.calls.map((c) => c.text), ['SELECT 1']);
  });

  it('GET /readyz is 503 while the database is down, /healthz stays 200', async () => {
    const down = fakePool(() => {
      throw Object.assign(new Error('connect ECONNREFUSED 127.0.0.1:5432'), { code: 'ECONNREFUSED' });
    });
    const { app, logs } = setup({ pool: down });
    assert.equal((await app.inject('/readyz')).statusCode, 503);
    assert.equal((await app.inject('/healthz')).statusCode, 200, 'liveness never depends on the database');
    const [warn] = logs.find('not ready: database check failed');
    assert.equal(warn.level, 'warn');
    assert.equal(warn.err.code, 'ECONNREFUSED');
  });

  it('GET /readyz answers 503 quickly when the database hangs', async () => {
    const hung = fakePool(() => new Promise(() => {})); // never answers
    const { app } = setup({ pool: hung, readinessTimeoutMs: 50 });
    const start = Date.now();
    const res = await app.inject('/readyz');
    assert.equal(res.statusCode, 503);
    assert.ok(Date.now() - start < 1000, 'did not hang with the database');
  });

  it('closing the app closes the database pool', async () => {
    const { app, pool } = setup();
    await app.close();
    assert.equal(pool.ended, true);
  });
});

describe('request ID', () => {
  it('generates one when the caller sends none', async () => {
    const { app } = setup();
    const res = await app.inject('/healthz');
    assert.match(res.headers['x-request-id'], UUID);
  });

  it('echoes a valid caller-supplied one', async () => {
    const { app } = setup();
    const res = await app.inject({ url: '/healthz', headers: { 'x-request-id': 'oggy-req.1_A' } });
    assert.equal(res.headers['x-request-id'], 'oggy-req.1_A');
  });

  for (const bad of ['has space', 'a'.repeat(129), '<script>', '']) {
    it(`replaces an invalid one (${JSON.stringify(bad.slice(0, 12))})`, async () => {
      const { app } = setup();
      const res = await app.inject({ url: '/healthz', headers: { 'x-request-id': bad } });
      assert.match(res.headers['x-request-id'], UUID);
    });
  }

  it('sets X-Content-Type-Options: nosniff on every response', async () => {
    const { app } = setup();
    for (const url of ['/healthz', '/nope']) {
      const res = await app.inject(url);
      assert.equal(res.headers['x-content-type-options'], 'nosniff');
    }
  });
});

describe('errors use the contract Error shape', () => {
  it('unknown route -> 404 NOT_FOUND with the request ID', async () => {
    const { app } = setup();
    const res = await app.inject({ url: '/api/nope', headers: { 'x-request-id': 'oggy-404' } });
    assert.equal(res.statusCode, 404);
    assert.deepEqual(res.json(), { error: { code: 'NOT_FOUND', message: 'no such route', requestId: 'oggy-404' } });
  });

  it('a crash -> 500 INTERNAL, details only in the log', async () => {
    const { app, logs } = setup();
    app.get('/boom', async () => {
      throw new Error('password=hunter2 in a SQL error');
    });
    const res = await app.inject('/boom');
    assert.equal(res.statusCode, 500);
    assert.equal(res.json().error.code, 'INTERNAL');
    assert.equal(res.json().error.message, 'internal error');
    assert.doesNotMatch(res.body, /hunter2|SQL|stack/);

    const [logged] = logs.find('unhandled error');
    assert.equal(logged.level, 'error');
    assert.match(logged.err.message, /hunter2/); // the operator still gets the full story
    assert.equal(logged.request_id, res.headers['x-request-id']);
  });

  describe('request body validation', () => {
    function withEchoRoute() {
      const ctx = setup();
      ctx.app.post(
        '/echo',
        {
          schema: {
            body: {
              type: 'object',
              required: ['name', 'priceCents'],
              additionalProperties: false,
              properties: { name: { type: 'string' }, priceCents: { type: 'integer' } },
            },
          },
        },
        async (req) => req.body,
      );
      return ctx;
    }

    it('accepts a valid body unchanged', async () => {
      const { app } = withEchoRoute();
      const res = await app.inject({ method: 'POST', url: '/echo', payload: { name: 'Mug', priceCents: 1299 } });
      assert.equal(res.statusCode, 200);
      assert.deepEqual(res.json(), { name: 'Mug', priceCents: 1299 });
    });

    it('missing field -> 400 VALIDATION_FAILED naming the field', async () => {
      const { app } = withEchoRoute();
      const res = await app.inject({ method: 'POST', url: '/echo', payload: { name: 'Mug' } });
      assert.equal(res.statusCode, 400);
      assert.equal(res.json().error.code, 'VALIDATION_FAILED');
      assert.match(res.json().error.message, /priceCents/);
    });

    it('unknown field -> 400 (rejected, not silently dropped)', async () => {
      const { app } = withEchoRoute();
      const res = await app.inject({
        method: 'POST',
        url: '/echo',
        payload: { name: 'Mug', priceCents: 1299, status: 'paid' },
      });
      assert.equal(res.statusCode, 400);
      assert.equal(res.json().error.code, 'VALIDATION_FAILED');
    });

    it('wrong type -> 400 (no "100" -> 100 conversion)', async () => {
      const { app } = withEchoRoute();
      const res = await app.inject({ method: 'POST', url: '/echo', payload: { name: 'Mug', priceCents: '1299' } });
      assert.equal(res.statusCode, 400);
    });

    it('broken JSON -> 400 VALIDATION_FAILED', async () => {
      const { app } = withEchoRoute();
      const res = await app.inject({
        method: 'POST',
        url: '/echo',
        headers: { 'content-type': 'application/json' },
        payload: '{"name": ',
      });
      assert.equal(res.statusCode, 400);
      assert.deepEqual(res.json().error.code, 'VALIDATION_FAILED');
      assert.equal(res.json().error.message, 'malformed request');
    });

    it('non-JSON content type -> 415', async () => {
      const { app } = withEchoRoute();
      const res = await app.inject({
        method: 'POST',
        url: '/echo',
        headers: { 'content-type': 'text/plain' },
        payload: 'hello',
      });
      assert.equal(res.statusCode, 415);
      assert.equal(res.json().error.code, 'UNSUPPORTED_MEDIA_TYPE');
    });

    it('body over 64 KiB -> 413', async () => {
      const { app } = withEchoRoute();
      const res = await app.inject({
        method: 'POST',
        url: '/echo',
        payload: { name: 'x'.repeat(70 * 1024), priceCents: 1 },
      });
      assert.equal(res.statusCode, 413);
      assert.equal(res.json().error.code, 'PAYLOAD_TOO_LARGE');
    });
  });
});

describe('access log', () => {
  it('writes one JSON line per request with the shared field names', async () => {
    const { app, logs } = setup();
    const res = await app.inject({ url: '/api/nope', headers: { 'x-request-id': 'oggy-log' } });
    const lines = logs.find('request');
    assert.equal(lines.length, 1);
    const [line] = lines;
    assert.equal(line.level, 'info');
    assert.equal(line.service, 'products');
    assert.equal(line.request_id, 'oggy-log');
    assert.equal(line.method, 'GET');
    assert.equal(line.route, 'unmatched');
    assert.equal(line.status, res.statusCode);
    assert.equal(typeof line.duration_ms, 'number');
    assert.ok(!Number.isNaN(Date.parse(line.ts)), 'ts is an ISO timestamp');
  });

  it('logs probes only at debug level', async () => {
    let { app, logs } = setup();
    await app.inject('/healthz');
    assert.equal(logs.find('request').length, 0);

    ({ app, logs } = setup({ env: { LOG_LEVEL: 'debug' } }));
    await app.inject('/healthz');
    const [line] = logs.find('request');
    assert.equal(line.level, 'debug');
    assert.equal(line.route, 'GET /healthz');
  });
});

describe('metrics', () => {
  it('counts requests by route pattern and status', async () => {
    const { app } = setup();
    await app.inject('/healthz');
    await app.inject('/healthz');
    await app.inject('/some/random/path');

    const res = await app.inject('/metrics');
    assert.equal(res.statusCode, 200);
    assert.match(res.headers['content-type'], /^text\/plain/);
    assert.match(res.body, /^http_requests_total\{route="GET \/healthz",code="200"\} 2$/m);
    assert.match(res.body, /^http_requests_total\{route="unmatched",code="404"\} 1$/m);
    assert.doesNotMatch(res.body, /random/, 'raw URLs never become labels');
    assert.match(res.body, /^http_request_duration_seconds_count\{route="GET \/healthz"\} 2$/m);
    assert.match(res.body, /^nodejs_eventloop_lag_seconds /m, 'default Node metrics are included');
  });
});
