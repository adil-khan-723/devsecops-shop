// Shared test helpers.

import net from 'node:net';
import { loadConfig } from '../src/config.js';

/** A config with defaults plus overrides, e.g. testConfig({ LOG_LEVEL: 'debug' }). */
export function testConfig(env = {}) {
  return loadConfig({ ...REQUIRED_ENV, ...env });
}

/** The settings that have no default. */
export const REQUIRED_ENV = Object.freeze({
  DB_PASSWORD: 'test-only',
  JWT_ISSUER: 'https://issuer.test/pool',
  JWT_CLIENT_IDS: 'frontend-client,partner-client',
});

/**
 * A stand-in for pg.Pool. `handler(sql, params)` returns the result, e.g.
 * { rows: [...] }, or throws to simulate a database error. Every query is
 * recorded in `calls`, so tests can check what SQL was sent with which values.
 */
export function fakePool(handler = () => ({ rows: [] })) {
  const calls = [];
  return {
    calls,
    ended: false,
    async query(text, params) {
      calls.push({ text, params });
      return handler(text, params);
    },
    on() {},
    async end() {
      this.ended = true;
    },
  };
}

/**
 * A stand-in for the Redis client: an in-memory Map. Set `fake.down = true`
 * to make every command fail, like a Redis outage.
 */
export function fakeRedis() {
  const store = new Map();
  const calls = [];
  const fake = {
    store,
    calls,
    down: false,
    closed: false,
    async get(key) {
      calls.push(['get', key]);
      if (fake.down) throw new Error('The client is closed');
      return store.get(key) ?? null;
    },
    async set(key, value, options) {
      calls.push(['set', key, options]);
      if (fake.down) throw new Error('The client is closed');
      store.set(key, value);
    },
    async del(keys) {
      calls.push(['del', keys]);
      if (fake.down) throw new Error('The client is closed');
      for (const k of keys) store.delete(k);
    },
    on() {},
    async connect() {},
    async close() {
      fake.closed = true;
    },
    destroy() {
      fake.closed = true;
    },
  };
  return fake;
}

/** Lets fire-and-forget work (like a cache write) finish before asserting. */
export const settle = () => new Promise((resolve) => setImmediate(resolve));

/** A log destination that keeps every JSON line, so tests can inspect logs. */
export function logCapture() {
  const lines = [];
  return {
    lines,
    stream: { write: (chunk) => lines.push(JSON.parse(chunk)) },
    find: (msg) => lines.filter((l) => l.msg === msg),
  };
}

/** A TCP port nothing is listening on right now. */
export async function freePort() {
  const srv = net.createServer();
  await new Promise((resolve) => srv.listen(0, '127.0.0.1', resolve));
  const { port } = srv.address();
  await new Promise((resolve) => srv.close(resolve));
  return port;
}
