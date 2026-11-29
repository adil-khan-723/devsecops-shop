// Shared test helpers.

import net from 'node:net';
import { loadConfig } from '../src/config.js';

/** A config with defaults plus overrides, e.g. testConfig({ LOG_LEVEL: 'debug' }). */
export function testConfig(env = {}) {
  return loadConfig({ DB_PASSWORD: 'test-only', ...env });
}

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
