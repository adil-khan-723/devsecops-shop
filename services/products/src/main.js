// Entry point.
//   node src/main.js               run the service
//   node src/main.js healthcheck   check a running one: exit 0 = ready, 1 = not
//                                  (for Docker HEALTHCHECK: the image has no curl)

import { setTimeout as sleep } from 'node:timers/promises';
import { loadConfig, parsePort } from './config.js';

const STOP_SIGNALS = ['SIGTERM', 'SIGINT']; // Kubernetes/Docker send SIGTERM; Ctrl+C sends SIGINT

/** Calls /readyz on the local port. Returns the process exit code. */
export async function healthcheck(env = process.env) {
  try {
    const port = parsePort(env); // only the port: no need to read secrets every 10 s
    const res = await fetch(`http://127.0.0.1:${port}/readyz`, { signal: AbortSignal.timeout(2000) });
    return res.ok ? 0 : 1;
  } catch {
    return 1;
  }
}

/**
 * Starts the server and resolves after a stop signal, once it has shut down
 * gracefully.
 * @param {object} [opts]
 * @param {Record<string, string | undefined>} [opts.env]
 * @param {import('node:stream').Writable} [opts.logStream]
 * @param {import('node:events').EventEmitter} [opts.signals]  process, or a fake in tests
 * @param {import('pg').Pool} [opts.pool]  a fake in tests; by default a real pool from the config
 */
export async function run({ env = process.env, logStream, signals = process, pool, redis, tracerProvider } = {}) {
  const config = loadConfig(env);
  // Loaded here, not at the top: the healthcheck runs every 10 s and only needs
  // config.js, so it shouldn't pay for loading Fastify and pg each time.
  const { buildApp } = await import('./app.js');
  if (!pool) {
    // The pool connects lazily: the service starts even if Postgres is down,
    // and /readyz says "not ready" until it's reachable.
    const { createPool } = await import('./db.js');
    let iamToken;
    if (config.db.authMode === 'iam') {
      const { rdsTokenSource } = await import('./iam.js');
      iamToken = await rdsTokenSource(config.db);
    }
    pool = createPool(config.db, { iamToken });
  }
  if (redis === undefined && config.redis) {
    const { createRedisClient } = await import('./cache.js');
    redis = createRedisClient(config.redis);
  }
  if (!tracerProvider) {
    const { createTracerProvider } = await import('./tracing.js');
    tracerProvider = await createTracerProvider(env);
  }
  const state = { ready: false };
  const app = buildApp({ config, pool, redis: redis ?? null, state, logStream, tracer: tracerProvider.getTracer('products') });
  // Not awaited: the service doesn't wait for Redis. Until it's connected,
  // cache calls fail fast and reads go to Postgres.
  redis?.connect().catch(() => {}); // failures are reported by watchRedis

  const stopSignal = waitForSignal(signals); // listen early: a SIGTERM during startup isn't lost
  // 0.0.0.0 = every network interface. Fastify's default (localhost) would be
  // unreachable from outside the container, even with `docker run -p`.
  await app.listen({ host: '0.0.0.0', port: config.port });
  state.ready = true;
  const { host, port, database, user, authMode, sslMode } = config.db; // never the password
  app.log.info(
    {
      port: config.port,
      db: { host, port, database, user, auth_mode: authMode, ssl_mode: sslMode },
      cache: config.redis ? { host: config.redis.host, port: config.redis.port, ttl_seconds: config.cacheTtlSeconds } : 'off',
    },
    'started',
  );

  const signal = await stopSignal;

  // Graceful shutdown, the same three steps as payments:
  //  1. Report "not ready" so Kubernetes / the load balancer stop sending new requests.
  //  2. Wait a moment for that change to reach them.
  //  3. Stop accepting connections and let in-flight requests finish.
  app.log.info({ signal, drain_seconds: config.shutdownDrainSeconds }, 'shutdown signal received');
  state.ready = false;
  await sleep(config.shutdownDrainSeconds * 1000);
  await app.close(); // also closes the database pool (onClose hook in app.js)
  // Send the spans still waiting in the batch, so the last requests' traces aren't lost.
  await tracerProvider.shutdown().catch((err) => app.log.warn({ err: { message: err.message } }, 'could not flush the last spans'));
  app.log.info('stopped cleanly');
}

function waitForSignal(emitter) {
  return new Promise((resolve) => {
    const onSignal = (signal) => {
      for (const s of STOP_SIGNALS) emitter.off(s, onSignal);
      resolve(signal);
    };
    for (const s of STOP_SIGNALS) emitter.on(s, onSignal);
  });
}

// Only when started directly (`node src/main.js`), not when a test imports this file.
if (import.meta.main) {
  if (process.argv[2] === 'healthcheck') {
    process.exitCode = await healthcheck();
  } else {
    try {
      await run();
    } catch (err) {
      console.error(`products: ${err.message}`);
      process.exitCode = 1;
    }
  }
}
