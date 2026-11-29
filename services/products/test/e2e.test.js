// The whole products service against real Postgres + real Redis, with real JWTs.
//
// Run with:  npm run test:integration
// Plain `npm test` skips this file.

import assert from 'node:assert/strict';
import { after, before, describe, it } from 'node:test';
import pg from 'pg';
import { buildApp } from '../src/app.js';
import { createRedisClient } from '../src/cache.js';
import { logCapture, settle, testConfig } from './helpers.js';
import { tokenKit } from './tokens.js';

const env = process.env;
const skip = env.TEST_DB_HOST && env.TEST_REDIS_HOST ? false : 'needs Postgres + Redis: run `npm run test:integration`';

describe('products end to end (real Postgres + Redis)', { skip }, () => {
  let app;
  let kit;
  let redis;
  let cleanup;

  before(async () => {
    kit = await tokenKit();
    const pool = new pg.Pool({
      host: env.TEST_DB_HOST,
      port: Number(env.TEST_DB_PORT),
      database: 'products',
      user: 'products_app',
      password: env.PRODUCTS_APP_PASSWORD,
    });
    redis = createRedisClient({ host: env.TEST_REDIS_HOST, port: Number(env.TEST_REDIS_PORT), password: env.TEST_REDIS_PASSWORD });
    await redis.connect();
    await redis.del(['products:list']); // start from an empty cache
    app = buildApp({ config: testConfig(), pool, redis, state: { ready: true }, logStream: logCapture().stream, tokenKeys: kit.keys });
    // The app role can't DELETE (least privilege), so the owner removes the test product.
    cleanup = async () => {
      const owner = new pg.Client({
        host: env.TEST_DB_HOST,
        port: Number(env.TEST_DB_PORT),
        database: 'products',
        user: 'products_owner',
        password: env.PRODUCTS_OWNER_PASSWORD,
      });
      await owner.connect();
      await owner.query("DELETE FROM products WHERE id = 'e2e-01'");
      await owner.end();
    };
  });
  after(async () => {
    await cleanup?.();
    await app?.close(); // closes the pool and Redis
  });

  it('list: MISS, then HIT; admin adds a product; list: MISS again and includes it', async () => {
    const first = await app.inject('/api/products');
    assert.equal(first.headers['x-cache'], 'MISS');
    assert.equal(first.json().items.length, 20);
    await settle();
    await new Promise((r) => setTimeout(r, 20)); // the real cache write is a network round trip

    const second = await app.inject('/api/products');
    assert.equal(second.headers['x-cache'], 'HIT');

    const created = await app.inject({
      method: 'POST',
      url: '/api/products',
      headers: { authorization: `Bearer ${await kit.admin()}` },
      payload: { id: 'e2e-01', name: 'End-to-End Test Mug', priceCents: 1499 },
    });
    assert.equal(created.statusCode, 201);
    assert.equal(await redis.exists('products:list'), 0, 'the write cleared the cached list');

    const third = await app.inject('/api/products');
    assert.equal(third.headers['x-cache'], 'MISS');
    assert.equal(third.json().items.length, 21);
    assert.ok(third.json().items.some((p) => p.id === 'e2e-01'));

    const again = await app.inject({
      method: 'POST',
      url: '/api/products',
      headers: { authorization: `Bearer ${await kit.admin()}` },
      payload: { id: 'e2e-01', name: 'Duplicate', priceCents: 1 },
    });
    assert.equal(again.statusCode, 409, 'Postgres primary key rejects the duplicate');
  });
});
