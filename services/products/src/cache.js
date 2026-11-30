// Redis cache for product reads: 60 seconds, cleared when a product is added.
//
// The cache is an optimisation, never a dependency. If Redis is slow or down,
// every call here quietly counts as a miss and the route reads Postgres
// instead. That's why Redis is NOT part of /readyz: products can serve
// traffic without it, just a little slower.

import { createClient } from '@redis/client';
import { childSpan } from './tracing.js';

// Longer than a healthy Redis ever takes (~1 ms), short enough that a sick
// one can't slow requests down noticeably.
const COMMAND_TIMEOUT_MS = 200;

export const KEYS = {
  list: 'products:list',
  item: (id) => `products:item:${id}`, // id is validated before it gets here
};

/** A Redis client that fails fast instead of making requests wait. */
export function createRedisClient({ host, port, password }) {
  return createClient({
    password,
    socket: {
      host,
      port,
      connectTimeout: 1000,
      // Reconnect forever, waiting 0.2 s, 0.4 s, 0.8 s ... up to 5 s between attempts.
      reconnectStrategy: (retries) => Math.min(100 * 2 ** retries, 5000),
    },
    // By default commands are QUEUED while disconnected, so every request
    // would hang until Redis came back. Reject them instead.
    disableOfflineQueue: true,
    // Give up on any command Redis doesn't answer in time, even one already sent.
    commandOptions: { timeout: COMMAND_TIMEOUT_MS, rejectInFlight: true },
  });
}

/**
 * Logs when the cache goes down or comes back, once per change (not on every
 * reconnect attempt). Also required: without an 'error' listener, a Redis
 * connection error would crash the process.
 */
export function watchRedis(client, log) {
  let state = 'unknown';
  client.on('ready', () => {
    if (state !== 'up') log.info('cache connected');
    state = 'up';
  });
  client.on('error', (err) => {
    if (state !== 'down') {
      log.warn({ err: { message: err.message, code: err.code } }, 'cache unavailable: reading from the database');
    }
    state = 'down';
  });
}

/**
 * @param {object} opts
 * @param {object | null} opts.client  a Redis client, or null when no cache is configured
 * @param {number} opts.ttlSeconds
 * @param {import('prom-client').Counter} opts.counter  products_cache_operations_total
 * @param {object} opts.log
 * @param {import('@opentelemetry/api').Tracer} [opts.tracer]  each Redis call becomes a span
 */
export function createCache({ client, ttlSeconds, counter, log, tracer }) {
  const count = (op, result) => counter.inc({ op, result });
  // In a trace, a cache HIT shows as one quick "redis GET"; a miss as a GET plus a "pg SELECT".
  const span = (op, key, fn) =>
    tracer ? childSpan(tracer, `redis ${op}`, { 'db.system.name': 'redis', 'db.operation.name': op, 'cache.key': key }, fn) : fn();

  return {
    enabled: client !== null,

    /** The cached value, or undefined on a miss, an error or when disabled. */
    async get(key) {
      if (!client) return undefined;
      try {
        const raw = await span('GET', key, () => client.get(key));
        count('get', raw === null ? 'miss' : 'hit');
        return raw === null ? undefined : JSON.parse(raw);
      } catch {
        count('get', 'error'); // the 'error' listener above already logged the outage
        return undefined;
      }
    },

    async set(key, value) {
      if (!client) return;
      try {
        await span('SET', key, () => client.set(key, JSON.stringify(value), { expiration: { type: 'EX', value: ttlSeconds } }));
        count('set', 'ok');
      } catch {
        count('set', 'error');
      }
    },

    async del(...keys) {
      if (!client) return;
      try {
        await span('DEL', keys.join(' '), () => client.del(keys));
        count('del', 'ok');
      } catch (err) {
        count('del', 'error');
        // Not fatal: the old entry still expires on its own within the TTL.
        log.warn({ err: { message: err.message }, keys, ttl_seconds: ttlSeconds }, 'cache invalidation failed: stale data possible until the TTL expires');
      }
    },
  };
}
