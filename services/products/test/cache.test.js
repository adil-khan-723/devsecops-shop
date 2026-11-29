// The Redis cache in front of product reads, with a fake Redis.
// (redis.test.js runs against a real one.)

import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { buildApp } from '../src/app.js';
import { fakePool, fakeRedis, logCapture, settle, testConfig } from './helpers.js';

const ROW = { id: 'kb-01', name: 'Mechanical Keyboard', description: '', price_cents: '8999', currency: 'USD' };

function setup({ redis = fakeRedis(), env = {} } = {}) {
  const pool = fakePool(() => ({ rows: [ROW] }));
  const logs = logCapture();
  const app = buildApp({ config: testConfig(env), pool, redis, state: { ready: true }, logStream: logs.stream });
  return { app, pool, redis, logs };
}

const metric = async (app, op, result) => {
  const body = (await app.inject('/metrics')).body;
  const m = body.match(new RegExp(`^products_cache_operations_total\\{op="${op}",result="${result}"\\} (\\d+)$`, 'm'));
  return m ? Number(m[1]) : 0;
};

describe('cache-aside for the product list', () => {
  it('first request reads Postgres (MISS) and fills the cache; the second is a HIT', async () => {
    const { app, pool, redis } = setup();

    const first = await app.inject('/api/products');
    assert.equal(first.headers['x-cache'], 'MISS');
    await settle();
    assert.ok(redis.store.has('products:list'));

    const second = await app.inject('/api/products');
    assert.equal(second.headers['x-cache'], 'HIT');
    assert.deepEqual(second.json(), first.json(), 'same answer from the cache');
    assert.equal(pool.calls.filter((c) => c.text.includes('FROM products')).length, 1, 'Postgres was read once');

    assert.equal(await metric(app, 'get', 'miss'), 1);
    assert.equal(await metric(app, 'get', 'hit'), 1);
  });

  it('stores entries with a 60-second expiry (TTL)', async () => {
    const { app, redis } = setup();
    await app.inject('/api/products');
    await settle();
    const set = redis.calls.find((c) => c[0] === 'set');
    assert.deepEqual(set, ['set', 'products:list', { expiration: { type: 'EX', value: 60 } }]);
  });

  it('CACHE_TTL_SECONDS changes the expiry', async () => {
    const { app, redis } = setup({ env: { CACHE_TTL_SECONDS: '5' } });
    await app.inject('/api/products');
    await settle();
    assert.equal(redis.calls.find((c) => c[0] === 'set')[2].expiration.value, 5);
  });

  it('searches bypass the cache', async () => {
    const { app, redis } = setup();
    const res = await app.inject('/api/products?q=key');
    assert.equal(res.headers['x-cache'], 'BYPASS');
    assert.equal(redis.calls.length, 0);
  });
});

describe('cache-aside for single products', () => {
  it('caches a found product under its own key', async () => {
    const { app, redis } = setup();
    assert.equal((await app.inject('/api/products/kb-01')).headers['x-cache'], 'MISS');
    await settle();
    assert.ok(redis.store.has('products:item:kb-01'));
    assert.equal((await app.inject('/api/products/kb-01')).headers['x-cache'], 'HIT');
  });

  it('never caches "not found" (a product added later must show up at once)', async () => {
    const redis = fakeRedis();
    const pool = fakePool(() => ({ rows: [] }));
    const app = buildApp({ config: testConfig(), pool, redis, state: { ready: true }, logStream: logCapture().stream });
    assert.equal((await app.inject('/api/products/zz-99')).statusCode, 404);
    await settle();
    assert.equal(redis.store.size, 0);
  });
});

describe('when Redis is down', () => {
  it('every read still works, straight from Postgres', async () => {
    const redis = fakeRedis();
    redis.down = true;
    const { app } = setup({ redis });
    for (const url of ['/api/products', '/api/products/kb-01']) {
      const res = await app.inject(url);
      assert.equal(res.statusCode, 200);
      assert.equal(res.headers['x-cache'], 'MISS');
    }
    assert.equal(await metric(app, 'get', 'error'), 2);
  });

  it('readiness does not depend on it', async () => {
    const redis = fakeRedis();
    redis.down = true;
    const { app } = setup({ redis });
    assert.equal((await app.inject('/readyz')).statusCode, 200);
  });
});

describe('without Redis configured', () => {
  it('reads go to Postgres every time (X-Cache: BYPASS)', async () => {
    const pool = fakePool(() => ({ rows: [ROW] }));
    const app = buildApp({ config: testConfig(), pool, state: { ready: true }, logStream: logCapture().stream });
    for (let i = 0; i < 2; i++) {
      assert.equal((await app.inject('/api/products')).headers['x-cache'], 'BYPASS');
    }
    assert.equal(pool.calls.length, 2);
  });
});

describe('lifecycle', () => {
  it('closing the app closes the Redis connection', async () => {
    const { app, redis } = setup();
    await app.close();
    assert.equal(redis.closed, true);
  });
});
