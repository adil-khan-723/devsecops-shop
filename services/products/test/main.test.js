// Tests for startup, the healthcheck command and graceful shutdown.

import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { EventEmitter, once } from 'node:events';
import { fileURLToPath } from 'node:url';
import { setTimeout as sleep } from 'node:timers/promises';
import { describe, it } from 'node:test';
import { healthcheck, run } from '../src/main.js';
import { fakePool, freePort, logCapture } from './helpers.js';

const MAIN = fileURLToPath(new URL('../src/main.js', import.meta.url));

async function waitFor(check, timeoutMs = 5000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await check()) return;
    await sleep(20);
  }
  throw new Error('timed out waiting');
}

describe('run(): start and graceful shutdown', () => {
  it('serves, then drains (not ready) before stopping cleanly', async () => {
    const port = await freePort();
    const logs = logCapture();
    const signals = new EventEmitter();
    const pool = fakePool();
    const running = run({
      env: { PORT: String(port), SHUTDOWN_DRAIN_SECONDS: '1', DB_PASSWORD: 'test-only' },
      logStream: logs.stream,
      signals,
      pool,
    });

    await waitFor(() => logs.find('started').length === 1);
    assert.equal(logs.find('started')[0].port, port);
    assert.equal((await fetch(`http://127.0.0.1:${port}/readyz`)).status, 200);

    signals.emit('SIGTERM', 'SIGTERM');
    await waitFor(() => logs.find('shutdown signal received').length === 1);
    // During the drain the server still answers, but says "not ready".
    assert.equal((await fetch(`http://127.0.0.1:${port}/readyz`)).status, 503);

    await running;
    assert.equal(pool.ended, true, 'database pool closed on shutdown');
    const [received] = logs.find('shutdown signal received');
    assert.equal(received.signal, 'SIGTERM');
    assert.equal(received.drain_seconds, 1);
    assert.equal(logs.find('stopped cleanly').length, 1);
    await assert.rejects(fetch(`http://127.0.0.1:${port}/healthz`), 'port is closed after shutdown');
  });

  it('rejects bad config before opening a port', async () => {
    await assert.rejects(run({ env: { PORT: 'abc' }, signals: new EventEmitter() }), /PORT must be 1-65535/);
  });
});

describe('healthcheck()', () => {
  it('returns 1 when nothing is listening', async () => {
    assert.equal(await healthcheck({ PORT: String(await freePort()) }), 1);
  });

  it('returns 1 when the config is invalid', async () => {
    assert.equal(await healthcheck({ PORT: 'abc' }), 1);
  });

  it('returns 0 for a ready server', async () => {
    const port = await freePort();
    const logs = logCapture();
    const signals = new EventEmitter();
    const running = run({
      env: { PORT: String(port), SHUTDOWN_DRAIN_SECONDS: '0', DB_PASSWORD: 'test-only' },
      logStream: logs.stream,
      signals,
      pool: fakePool(),
    });
    await waitFor(() => logs.find('started').length === 1);

    assert.equal(await healthcheck({ PORT: String(port) }), 0);

    signals.emit('SIGINT', 'SIGINT');
    await running;
  });
});

// The real thing: a separate `node src/main.js` process, stopped with a real
// SIGTERM, exactly what `docker stop` and Kubernetes do.
describe('as a real process', () => {
  it('exits 0 after SIGTERM, with the shutdown logged', async () => {
    const port = await freePort();
    const child = spawn(process.execPath, [MAIN], {
      // The real pool connects lazily, so no database is needed just to start and stop.
      env: { ...process.env, PORT: String(port), SHUTDOWN_DRAIN_SECONDS: '0', LOG_LEVEL: 'info', DB_PASSWORD: 'x', DB_PORT: '1' },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let stdout = '';
    child.stdout.on('data', (d) => (stdout += d));

    await waitFor(() => stdout.includes('"msg":"started"'));
    const exited = once(child, 'exit');
    child.kill('SIGTERM');
    const [code] = await exited;

    assert.equal(code, 0);
    assert.match(stdout, /"msg":"shutdown signal received"/);
    assert.match(stdout, /"msg":"stopped cleanly"/);
  });

  it('exits 1 with a clear message on bad config', async () => {
    const child = spawn(process.execPath, [MAIN], {
      env: { ...process.env, PORT: 'abc' },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let stderr = '';
    child.stderr.on('data', (d) => (stderr += d));
    const [code] = await once(child, 'exit');

    assert.equal(code, 1);
    assert.equal(stderr.trim(), 'products: PORT must be 1-65535, got "abc"');
  });

  it('`healthcheck` subcommand exits 1 when no server is running', async () => {
    const child = spawn(process.execPath, [MAIN, 'healthcheck'], {
      env: { ...process.env, PORT: String(await freePort()) },
      stdio: 'ignore',
    });
    const [code] = await once(child, 'exit');
    assert.equal(code, 1);
  });
});
