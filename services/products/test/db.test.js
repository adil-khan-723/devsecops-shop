// Tests against a real Postgres, set up exactly like the real one (roles from
// db/bootstrap/bootstrap.sql, tables from Flyway migrations).
//
// Run with:  npm run test:integration   (scripts/with-test-deps.sh starts and removes it)
// Plain `npm test` skips this file.

import assert from 'node:assert/strict';
import { after, before, describe, it } from 'node:test';
import pg from 'pg';
import { buildApp } from '../src/app.js';
import { productsRepo } from '../src/products-repo.js';
import { logCapture, testConfig } from './helpers.js';

const env = process.env;
const skip = env.TEST_DB_HOST ? false : 'needs Postgres: run `npm run test:integration`';

function connect(user, password, database = 'products') {
  return new pg.Pool({ host: env.TEST_DB_HOST, port: Number(env.TEST_DB_PORT), database, user, password, max: 2 });
}

// Postgres error code 42501 = insufficient_privilege ("permission denied").
const DENIED = { code: '42501' };

describe('products database (real Postgres)', { skip }, () => {
  let app;
  let owner;
  let pool;

  before(() => {
    app = connect('products_app', env.PRODUCTS_APP_PASSWORD);
    owner = connect('products_owner', env.PRODUCTS_OWNER_PASSWORD);
  });
  after(async () => {
    await app?.end();
    await owner?.end();
  });

  describe('migrations', () => {
    it('V1 and V2 ran first, and every migration so far succeeded (later ones may be added)', async () => {
      const { rows } = await owner.query(
        'SELECT version, success FROM flyway_schema_history WHERE version IS NOT NULL ORDER BY installed_rank',
      );
      assert.deepEqual(rows.slice(0, 2), [
        { version: '1', success: true },
        { version: '2', success: true },
      ]);
      assert.ok(rows.every((r) => r.success), JSON.stringify(rows));
    });

    it('seeded 20 products', async () => {
      const { rows } = await app.query('SELECT count(*)::int AS n FROM products');
      assert.equal(rows[0].n, 20);
    });

    it('CHECK constraints back up the contract', async () => {
      const bad = [
        ["('UPPER', 'x', 100)", /products_id_check/],
        ["('ok-1', '', 100)", /products_name_check/],
        ["('ok-2', 'x', 0)", /products_price_cents_check/],
      ];
      for (const [values, constraint] of bad) {
        await assert.rejects(app.query(`INSERT INTO products (id, name, price_cents) VALUES ${values}`), constraint);
      }
    });
  });

  describe('repository SQL', () => {
    it('lists everything, sorted by lower-cased name in byte order (same on every OS)', async () => {
      const items = await productsRepo(app).list();
      assert.equal(items.length, 20);
      const keys = items.map((p) => p.name.toLowerCase());
      // JavaScript's < compares code units: the same as Postgres' "C" collation for these names.
      assert.deepEqual(keys, [...keys].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0)));
      assert.deepEqual(
        items.slice(0, 4).map((p) => p.id),
        ['cam-01', 'mon-24', 'mon-27', 'hub-01'],
        'digits sort first: "1080p", "24-inch", "27-inch", "7-port"',
      );
    });

    it('searches case-insensitively', async () => {
      const ids = (await productsRepo(app).list({ q: 'KEYBOARD' })).map((p) => p.id);
      assert.deepEqual(ids.sort(), ['kb-01', 'kb-02']);
    });

    it('treats % and _ in a search as plain characters', async () => {
      assert.equal((await productsRepo(app).list({ q: '%' })).length, 0);
      assert.equal((await productsRepo(app).list({ q: '_' })).length, 0);
    });

    it('treats SQL in a search as plain text', async () => {
      assert.equal((await productsRepo(app).list({ q: "'; DROP TABLE products; --" })).length, 0);
      const { rows } = await app.query('SELECT count(*)::int AS n FROM products');
      assert.equal(rows[0].n, 20, 'table still there');
    });

    it('gets one product with priceCents as a number', async () => {
      assert.deepEqual(await productsRepo(app).get('kb-01'), {
        id: 'kb-01',
        name: 'Mechanical Keyboard',
        description: 'Full-size, hot-swappable switches, white backlight.',
        priceCents: 8999,
        currency: 'USD',
      });
      assert.equal(await productsRepo(app).get('zz-99'), null);
    });
  });

  describe('through HTTP', () => {
    before(() => {
      pool = connect('products_app', env.PRODUCTS_APP_PASSWORD);
    });

    it('GET /readyz is 200 and GET /api/products/kb-01 works end to end', async () => {
      const server = buildApp({ config: testConfig(), pool, state: { ready: true }, logStream: logCapture().stream });
      assert.equal((await server.inject('/readyz')).statusCode, 200);
      const res = await server.inject('/api/products/kb-01');
      assert.equal(res.statusCode, 200);
      assert.equal(res.json().priceCents, 8999);
      await server.close(); // also ends the pool
    });
  });

  // PROJECT_GOAL §5.8: the running app must not be able to damage the schema,
  // even if an attacker controls it. These are the database's own answers.
  describe('least privilege for products_app', () => {
    it('can SELECT, INSERT and UPDATE products (what the service needs)', async () => {
      const client = await app.connect();
      try {
        await client.query('BEGIN');
        await client.query("INSERT INTO products (id, name, price_cents) VALUES ('tmp-1', 'Temp', 100)");
        await client.query("UPDATE products SET price_cents = 200 WHERE id = 'tmp-1'");
        await client.query('ROLLBACK');
      } finally {
        client.release();
      }
    });

    it('cannot DROP the table', async () => {
      await assert.rejects(app.query('DROP TABLE products'), DENIED);
    });

    it('cannot DELETE or TRUNCATE', async () => {
      await assert.rejects(app.query('DELETE FROM products'), DENIED);
      await assert.rejects(app.query('TRUNCATE products'), DENIED);
    });

    it('cannot CREATE or ALTER anything', async () => {
      await assert.rejects(app.query('CREATE TABLE evil (x int)'), DENIED);
      await assert.rejects(app.query('ALTER TABLE products ADD COLUMN x int'), DENIED);
    });

    it("cannot read or rewrite Flyway's migration history", async () => {
      await assert.rejects(app.query('SELECT * FROM flyway_schema_history'), DENIED);
      await assert.rejects(app.query('UPDATE flyway_schema_history SET success = true'), DENIED);
    });
  });

  describe('database per service', () => {
    it("orders' app role cannot even connect to the products database", async () => {
      const intruder = connect('orders_app', env.ORDERS_APP_PASSWORD, 'products');
      try {
        await assert.rejects(intruder.query('SELECT 1'), DENIED);
      } finally {
        await intruder.end();
      }
    });
  });
});
