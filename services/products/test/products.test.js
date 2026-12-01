// Product routes with a fake database: checks the HTTP behaviour and exactly
// which SQL and parameters are sent. (db.test.js runs the same SQL for real.)

import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { buildApp } from '../src/app.js';
import { fakePool, logCapture, testConfig } from './helpers.js';

// Rows as node-postgres returns them: snake_case, bigint as a string.
const ROWS = [
  { id: 'kb-01', name: 'Mechanical Keyboard', description: 'Clicky.', price_cents: '8999', currency: 'USD' },
  { id: 'ms-01', name: 'Ergonomic Mouse', description: '', price_cents: '3999', currency: 'USD' },
];

function setup(handler = () => ({ rows: ROWS })) {
  const pool = fakePool(handler);
  const logs = logCapture();
  const app = buildApp({ config: testConfig(), pool, state: { ready: true }, logStream: logs.stream });
  return { app, pool, logs };
}

describe('GET /api/products', () => {
  it('returns every product in the contract shape', async () => {
    const { app, pool } = setup();
    const res = await app.inject('/api/products');
    assert.equal(res.statusCode, 200);
    assert.deepEqual(res.json(), {
      items: [
        { id: 'kb-01', name: 'Mechanical Keyboard', description: 'Clicky.', priceCents: 8999, currency: 'USD' },
        { id: 'ms-01', name: 'Ergonomic Mouse', description: '', priceCents: 3999, currency: 'USD' },
      ],
    });
    assert.equal(typeof res.json().items[0].priceCents, 'number', 'bigint string converted to a number');
    assert.equal(pool.calls.length, 1);
    assert.doesNotMatch(pool.calls[0].text, /WHERE/);
    assert.match(pool.calls[0].text, /LIMIT \$1$/);
    assert.deepEqual(pool.calls[0].params, [100], 'at most 100 products (the contract\'s maxItems)');
  });

  it('?q= searches names, sending q as a parameter (never inside the SQL text)', async () => {
    const { app, pool } = setup();
    await app.inject("/api/products?q=key'; DROP TABLE products; --");
    const [call] = pool.calls;
    assert.match(call.text, /WHERE name ILIKE \$1/);
    assert.doesNotMatch(call.text, /DROP/);
    assert.match(call.text, /LIMIT \$2$/);
    assert.deepEqual(call.params, ["%key'; DROP TABLE products; --%", 100]);
  });

  it('?q= escapes LIKE wildcards, so "50%" means a literal 50%', async () => {
    const { app, pool } = setup();
    await app.inject('/api/products?q=50%25_off');
    assert.deepEqual(pool.calls[0].params, ['%50\\%\\_off%', 100]);
  });

  it('an empty ?q= means no filter', async () => {
    const { app, pool } = setup();
    await app.inject('/api/products?q=');
    assert.doesNotMatch(pool.calls[0].text, /WHERE/);
  });

  it('?q= longer than 64 characters -> 400 VALIDATION_FAILED', async () => {
    const { app, pool } = setup();
    const res = await app.inject(`/api/products?q=${'a'.repeat(65)}`);
    assert.equal(res.statusCode, 400);
    assert.equal(res.json().error.code, 'VALIDATION_FAILED');
    assert.equal(pool.calls.length, 0, 'never reached the database');
  });

  it('?q= given twice -> 400', async () => {
    const { app } = setup();
    assert.equal((await app.inject('/api/products?q=a&q=b')).statusCode, 400);
  });

  it('never sends columns outside the contract', async () => {
    const { app } = setup(() => ({ rows: [{ ...ROWS[0], cost_cents: '1200', supplier: 'secret' }] }));
    const body = (await app.inject('/api/products')).body;
    assert.doesNotMatch(body, /cost|supplier|secret/);
  });

  it('a database error -> 500 INTERNAL with no SQL details', async () => {
    const { app, logs } = setup(() => {
      throw new Error('relation "products" does not exist');
    });
    const res = await app.inject('/api/products');
    assert.equal(res.statusCode, 500);
    assert.deepEqual(res.json().error.code, 'INTERNAL');
    assert.doesNotMatch(res.body, /relation|products"/);
    assert.match(logs.find('unhandled error')[0].err.message, /relation "products" does not exist/);
  });
});

describe('GET /api/products/:id', () => {
  it('returns the product', async () => {
    const { app, pool } = setup(() => ({ rows: [ROWS[0]] }));
    const res = await app.inject('/api/products/kb-01');
    assert.equal(res.statusCode, 200);
    assert.deepEqual(res.json(), {
      id: 'kb-01',
      name: 'Mechanical Keyboard',
      description: 'Clicky.',
      priceCents: 8999,
      currency: 'USD',
    });
    assert.match(pool.calls[0].text, /WHERE id = \$1/);
    assert.deepEqual(pool.calls[0].params, ['kb-01']);
  });

  it('unknown ID -> 404 NOT_FOUND with the request ID', async () => {
    const { app } = setup(() => ({ rows: [] }));
    const res = await app.inject({ url: '/api/products/zz-99', headers: { 'x-request-id': 'oggy-nf' } });
    assert.equal(res.statusCode, 404);
    assert.deepEqual(res.json(), { error: { code: 'NOT_FOUND', message: 'product not found', requestId: 'oggy-nf' } });
  });

  for (const bad of ['KB-01', 'kb_01', 'a', 'x'.repeat(33), '-kb', 'kb--01', '%27%20OR%201%3D1']) {
    it(`an ID that can't exist (${bad.slice(0, 16)}) -> 404 without touching the database`, async () => {
      const { app, pool } = setup();
      const res = await app.inject(`/api/products/${bad}`);
      assert.equal(res.statusCode, 404);
      assert.equal(pool.calls.length, 0);
    });
  }
});
