// The cache against a real Redis (password-protected, like the real one).
//
// Run with:  npm run test:integration   (scripts/with-test-deps.sh starts it)
// Plain `npm test` skips this file.

import assert from 'node:assert/strict';
import { after, before, describe, it } from 'node:test';
import { createCache, createRedisClient, watchRedis } from '../src/cache.js';
import { createMetrics } from '../src/metrics.js';
import { freePort, logCapture } from './helpers.js';

const env = process.env;
const skip = env.TEST_REDIS_HOST ? false : 'needs Redis: run `npm run test:integration`';
const real = () => ({ host: env.TEST_REDIS_HOST, port: Number(env.TEST_REDIS_PORT), password: env.TEST_REDIS_PASSWORD });

function cacheFor(client, ttlSeconds = 60) {
  const logs = logCapture();
  const log = { info: (o, m) => logs.lines.push({ msg: m ?? o }), warn: (o, m) => logs.lines.push({ msg: m, ...o }) };
  watchRedis(client, log);
  return { cache: createCache({ client, ttlSeconds, counter: createMetrics().cache, log }), logs };
}

describe('Redis cache (real Redis)', { skip }, () => {
  let client;

  before(async () => {
    client = createRedisClient(real());
    await client.connect();
  });
  after(async () => {
    await client?.close();
  });

  it('round-trips a value and sets the expiry', async () => {
    const { cache } = cacheFor(client, 60);
    await cache.set('test:roundtrip', { items: [{ id: 'kb-01', priceCents: 8999 }] });
    assert.deepEqual(await cache.get('test:roundtrip'), { items: [{ id: 'kb-01', priceCents: 8999 }] });
    const ttl = await client.ttl('test:roundtrip');
    assert.ok(ttl > 55 && ttl <= 60, `TTL is about 60 s (got ${ttl})`);
  });

  it('del removes entries (what a product write does)', async () => {
    const { cache } = cacheFor(client);
    await cache.set('test:a', 1);
    await cache.set('test:b', 2);
    await cache.del('test:a', 'test:b');
    assert.equal(await cache.get('test:a'), undefined);
    assert.equal(await cache.get('test:b'), undefined);
  });

  it('entries really expire', async () => {
    const { cache } = cacheFor(client, 1);
    await cache.set('test:short', 'x');
    await new Promise((r) => setTimeout(r, 1100));
    assert.equal(await cache.get('test:short'), undefined);
  });

  it('a wrong password: Redis refuses, reads fall back, the reason is logged once', async () => {
    const bad = createRedisClient({ ...real(), password: 'wrong' });
    const { cache, logs } = cacheFor(bad);
    // Not awaited: the client keeps retrying forever (as in production), so
    // connect() would never settle.
    bad.connect().catch(() => {});
    await new Promise((r) => setTimeout(r, 300));

    assert.equal(await cache.get('anything'), undefined);
    const warnings = logs.lines.filter((l) => l.msg === 'cache unavailable: reading from the database');
    assert.equal(warnings.length, 1);
    assert.match(warnings[0].err.message, /WRONGPASS|invalid username-password/);
    bad.destroy();
  });
});

describe('Redis unreachable (nothing listening)', () => {
  it('get() answers "miss" at once instead of waiting', async () => {
    const client = createRedisClient({ host: '127.0.0.1', port: await freePort(), password: 'x' });
    const { cache, logs } = cacheFor(client);
    client.connect().catch(() => {});

    const start = Date.now();
    assert.equal(await cache.get('anything'), undefined);
    assert.ok(Date.now() - start < 300, 'failed fast (offline queue disabled)');

    await new Promise((r) => setTimeout(r, 300)); // let a few reconnect attempts fail
    const warnings = logs.lines.filter((l) => l.msg === 'cache unavailable: reading from the database');
    assert.equal(warnings.length, 1, 'the outage is logged once, not on every retry');
    client.destroy();
  });
});
