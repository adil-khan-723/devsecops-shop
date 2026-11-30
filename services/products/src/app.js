// The HTTP app: the shared behaviour every route gets (request ID, access log,
// metrics, one error format) plus the routes themselves.
//
// main.js starts it on a port. Tests call buildApp() and send fake requests
// with app.inject(), without opening a port.

import { randomUUID } from 'node:crypto';
import Fastify, { LogController } from 'fastify';
import { createVerifier, remoteKeys } from './auth.js';
import { createCache, watchRedis } from './cache.js';
import { sendError } from './errors.js';
import { loggerOptions } from './logger.js';
import { createMetrics } from './metrics.js';
import { productsRepo } from './products-repo.js';
import { healthRoutes } from './routes/health.js';
import { productRoutes } from './routes/products.js';
import { localTracer, traceRequests, tracedPool } from './tracing.js';

// A caller-supplied request ID is only trusted if it looks like an ID. Anything
// else (too long, spaces, characters that could forge log lines) is replaced.
const VALID_REQUEST_ID = /^[A-Za-z0-9._-]{1,128}$/;

// Probes run every few seconds; logging them at info would bury real traffic.
const QUIET_ROUTES = new Set(['GET /healthz', 'GET /readyz', 'GET /metrics']);

// Client errors Fastify itself can raise, mapped to our Error codes. The
// messages are fixed strings: error text never echoes internals to the caller.
const CLIENT_ERRORS = {
  400: ['VALIDATION_FAILED', 'malformed request'],
  404: ['NOT_FOUND', 'not found'],
  405: ['METHOD_NOT_ALLOWED', 'method not allowed'],
  413: ['PAYLOAD_TOO_LARGE', 'request body too large'],
  415: ['UNSUPPORTED_MEDIA_TYPE', 'unsupported content type'],
};

/**
 * @param {object} opts
 * @param {ReturnType<typeof import('./config.js').loadConfig>} opts.config
 * @param {import('pg').Pool} opts.pool  Postgres pool (a fake in unit tests)
 * @param {object | null} [opts.redis]  Redis client, or null for no cache
 * @param {{ ready: boolean }} [opts.state]  readiness flag, flipped by main.js
 * @param {import('node:stream').Writable} [opts.logStream]  tests capture logs here
 * @param {number} [opts.readinessTimeoutMs]  how long /readyz waits for the database
 * @param {Function} [opts.tokenKeys]  public keys for JWTs; default: fetched from JWT_JWKS_URL
 * @param {import('@opentelemetry/api').Tracer} [opts.tracer]  default: trace IDs, nothing exported
 */
export function buildApp({
  config,
  pool,
  redis = null,
  state = { ready: false },
  logStream,
  readinessTimeoutMs = 1000,
  tokenKeys = remoteKeys(config.auth.jwksUrl),
  tracer = localTracer(),
}) {
  const metrics = createMetrics();

  const app = Fastify({
    logger: loggerOptions(config.logLevel, logStream),
    logController: new LogController({
      disableRequestLogging: true, // we log exactly one line per request ourselves (onResponse below)
      requestIdLogLabel: 'request_id',
    }),
    requestIdHeader: false, //      don't trust X-Request-Id blindly: genReqId validates it
    genReqId: requestIdFor,
    bodyLimit: 64 * 1024, //        a product is < 2 KB; refuse huge bodies early
    requestTimeout: 30_000, //      drop clients that send a request too slowly (Slowloris)
    ajv: {
      customOptions: {
        // Fastify's defaults would silently DELETE unknown fields and CONVERT
        // types ("100" -> 100). Our contract says: reject them with 400.
        removeAdditional: false,
        coerceTypes: false,
      },
    },
  });

  // The API speaks JSON only. Fastify also parses text/plain by default; turn
  // that off so anything that isn't JSON gets 415 before reaching a handler.
  app.removeContentTypeParser('text/plain');

  app.addHook('onRequest', async (req, reply) => {
    reply.header('x-request-id', req.id);
    reply.header('x-content-type-options', 'nosniff');
  });
  traceRequests(app, tracer); // after the request ID: the span records it

  // One access-log line + metrics per request, after the response is sent.
  app.addHook('onResponse', async (req, reply) => {
    const route = routeLabel(req);
    const status = reply.statusCode;
    metrics.requests.inc({ route, code: String(status) });
    metrics.duration.observe({ route }, reply.elapsedTime / 1000);

    const level = QUIET_ROUTES.has(route) ? 'debug' : 'info';
    req.log[level](
      { method: req.method, route, status, duration_ms: Math.round(reply.elapsedTime) },
      'request',
    );
  });

  app.setErrorHandler((err, req, reply) => {
    if (err.validation) {
      // Schema validation failed. Ajv's message names the field and the rule
      // ("body must have required property 'name'"), which is safe and useful.
      return sendError(reply, 400, 'VALIDATION_FAILED', err.message);
    }
    if (err.statusCode >= 400 && err.statusCode < 500) {
      const [code, message] = CLIENT_ERRORS[err.statusCode] ?? ['BAD_REQUEST', 'bad request'];
      return sendError(reply, err.statusCode, code, message);
    }
    // A bug or a failed dependency: log everything, tell the caller nothing.
    req.log.error({ err }, 'unhandled error');
    return sendError(reply, 500, 'INTERNAL', 'internal error');
  });

  app.setNotFoundHandler((req, reply) => sendError(reply, 404, 'NOT_FOUND', 'no such route'));

  // An idle pooled connection can fail at any time (database restart, network
  // blip). The pool reports that as an 'error' event; with no listener, Node
  // would crash the whole process. Log it: the pool replaces the connection.
  pool.on('error', (err) => app.log.error({ err }, 'idle database connection failed'));
  app.addHook('onClose', async () => pool.end()); // close connections on shutdown

  if (redis) {
    watchRedis(redis, app.log);
    app.addHook('onClose', async () => {
      try {
        await redis.close();
      } catch {
        redis.destroy(); // never connected, or already gone
      }
    });
  }
  const cache = createCache({ client: redis, ttlSeconds: config.cacheTtlSeconds, counter: metrics.cache, log: app.log, tracer });

  healthRoutes(app, { state, metrics, readinessTimeoutMs, pingDb: () => pool.query('SELECT 1') });
  const verify = createVerifier({ issuer: config.auth.issuer, clientIds: config.auth.clientIds, keys: tokenKeys });
  // Queries made while handling a request become child spans (the readiness
  // ping uses the plain pool: probes aren't traced).
  productRoutes(app, { repo: productsRepo(tracedPool(pool, tracer)), cache, verify });

  return app;
}

function requestIdFor(rawReq) {
  const id = rawReq.headers['x-request-id'];
  return typeof id === 'string' && VALID_REQUEST_ID.test(id) ? id : randomUUID();
}

// The matched route pattern ("GET /api/products/:id"), never the raw URL, so
// metrics can't be flooded with one label per random path someone tries.
function routeLabel(req) {
  if (req.is404 || !req.routeOptions.url) return 'unmatched';
  return `${req.method} ${req.routeOptions.url}`;
}
