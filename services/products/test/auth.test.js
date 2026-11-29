// Token checks, POST /api/products (admin) and GET /api/partner/catalog.

import assert from 'node:assert/strict';
import http from 'node:http';
import { createSecretKey } from 'node:crypto';
import { before, describe, it } from 'node:test';
import { generateKeyPair } from 'jose';
import { buildApp } from '../src/app.js';
import { fakePool, fakeRedis, freePort, logCapture, settle, testConfig } from './helpers.js';
import { tokenKit, unsignedToken } from './tokens.js';

let kit;
before(async () => {
  kit = await tokenKit();
});

const NEW = { id: 'pad-01', name: 'Mouse Pad', priceCents: 999 };
const CREATED_ROW = { id: 'pad-01', name: 'Mouse Pad', description: '', price_cents: '999', currency: 'USD' };

function setup({ handler = () => ({ rows: [CREATED_ROW] }), tokenKeys = kit.keys, redis = fakeRedis() } = {}) {
  const pool = fakePool(handler);
  const logs = logCapture();
  const app = buildApp({ config: testConfig(), pool, redis, state: { ready: true }, logStream: logs.stream, tokenKeys });
  return { app, pool, redis, logs };
}

const post = (app, token, payload = NEW) =>
  app.inject({ method: 'POST', url: '/api/products', payload, headers: token ? { authorization: `Bearer ${token}` } : {} });

describe('401: who are you?', () => {
  it('no token', async () => {
    const res = await post(setup().app);
    assert.equal(res.statusCode, 401);
    assert.equal(res.headers['www-authenticate'], 'Bearer');
    assert.equal(res.json().error.code, 'UNAUTHORIZED');
  });

  it('not a Bearer token', async () => {
    const res = await setup().app.inject({ method: 'POST', url: '/api/products', payload: NEW, headers: { authorization: 'Basic b2dneTpwdw==' } });
    assert.equal(res.statusCode, 401);
  });

  const cases = {
    'garbage instead of a JWT': async () => 'not.a.jwt',
    expired: async () => kit.sign({ 'cognito:groups': ['admin'] }, { exp: Math.floor(Date.now() / 1000) - 120 }),
    'from another issuer': async () => kit.sign({ iss: 'https://evil.test/pool', 'cognito:groups': ['admin'] }),
    'signed by someone else\'s key (same key ID)': async () => {
      const other = await generateKeyPair('RS256');
      return kit.sign({ 'cognito:groups': ['admin'] }, { key: other.privateKey });
    },
    'unknown key ID': async () => kit.sign({ 'cognito:groups': ['admin'] }, { kid: 'nope' }),
    'alg "none" (unsigned)': async () =>
      unsignedToken({ iss: 'https://issuer.test/pool', sub: 'x', token_use: 'access', client_id: 'frontend-client', 'cognito:groups': ['admin'], exp: 9999999999 }),
    'HS256 "signed" with a guessable secret': async () =>
      kit.sign({ 'cognito:groups': ['admin'] }, { alg: 'HS256', key: createSecretKey(Buffer.from('public-key-as-secret')) }),
    'an ID token instead of an access token': async () => kit.sign({ token_use: 'id', 'cognito:groups': ['admin'] }),
    'missing token_use': async () => kit.sign({ token_use: undefined, 'cognito:groups': ['admin'] }),
    'issued to an unknown app client': async () => kit.sign({ client_id: 'someone-elses-app', 'cognito:groups': ['admin'] }),
  };
  for (const [name, makeToken] of Object.entries(cases)) {
    it(`${name} -> 401, reason only in the log`, async () => {
      const { app, logs, pool } = setup();
      const res = await post(app, await makeToken());
      assert.equal(res.statusCode, 401);
      assert.deepEqual(res.json().error.message, 'invalid or expired token');
      assert.match(res.headers['www-authenticate'], /invalid_token/);
      assert.equal(logs.find('rejected token').length, 1);
      assert.equal(pool.calls.length, 0, 'nothing reached the database');
    });
  }
});

describe('403: valid token, not allowed', () => {
  it('a customer cannot add products', async () => {
    const { app, logs } = setup();
    const res = await post(app, await kit.customer());
    assert.equal(res.statusCode, 403);
    assert.deepEqual(res.json().error.code, 'FORBIDDEN');
    assert.equal(logs.find('forbidden: missing group')[0].user_id, 'oggy-customer-sub');
  });

  it('a partner token cannot add products', async () => {
    assert.equal((await post(setup().app, await kit.partner())).statusCode, 403);
  });
});

describe('503: cannot check tokens right now', () => {
  it('when the identity provider (JWKS) is unreachable, the answer is not 401', async () => {
    const down = async () => {
      throw new TypeError('fetch failed');
    };
    const { app, logs } = setup({ tokenKeys: down });
    const res = await post(app, await kit.admin());
    assert.equal(res.statusCode, 503);
    assert.equal(res.json().error.code, 'AUTH_UNAVAILABLE');
    assert.equal(logs.find('cannot verify tokens: identity provider unreachable?').length, 1);
  });
});

describe('POST /api/products as admin', () => {
  it('201 with the product, a Location header, and an INSERT with parameters', async () => {
    const { app, pool } = setup();
    const res = await post(app, await kit.admin());
    assert.equal(res.statusCode, 201);
    assert.equal(res.headers.location, '/api/products/pad-01');
    assert.deepEqual(res.json(), { id: 'pad-01', name: 'Mouse Pad', description: '', priceCents: 999, currency: 'USD' });
    const insert = pool.calls.find((c) => c.text.startsWith('INSERT'));
    assert.deepEqual(insert.params, ['pad-01', 'Mouse Pad', '', 999], 'description defaults to ""');
  });

  it('clears the cached list, so the new product shows up at once', async () => {
    const redis = fakeRedis();
    redis.store.set('products:list', JSON.stringify({ items: [] }));
    const { app } = setup({ redis });
    await post(app, await kit.admin());
    assert.equal(redis.store.has('products:list'), false);
    assert.deepEqual(redis.calls.find((c) => c[0] === 'del'), ['del', ['products:list', 'products:item:pad-01']]);
  });

  it('writes an audit line naming the admin', async () => {
    const { app, logs } = setup();
    await post(app, await kit.admin());
    const [audit] = logs.find('product created');
    assert.equal(audit.user_id, 'oggy-admin-sub');
    assert.equal(audit.product_id, 'pad-01');
    assert.equal(logs.find('request')[0].user_id, 'oggy-admin-sub', 'the access log names the user too');
  });

  it('an existing ID -> 409 PRODUCT_EXISTS', async () => {
    const { app } = setup({
      handler: () => {
        throw Object.assign(new Error('duplicate key value violates unique constraint "products_pkey"'), { code: '23505' });
      },
    });
    const res = await post(app, await kit.admin());
    assert.equal(res.statusCode, 409);
    assert.equal(res.json().error.code, 'PRODUCT_EXISTS');
    assert.doesNotMatch(res.body, /products_pkey/);
  });

  const invalid = {
    'missing name': { id: 'pad-01', priceCents: 1 },
    'bad id': { ...NEW, id: 'Pad_01' },
    'price 0': { ...NEW, priceCents: 0 },
    'price as a string': { ...NEW, priceCents: '999' },
    'extra field (currency)': { ...NEW, currency: 'EUR' },
    'name too long': { ...NEW, name: 'x'.repeat(101) },
  };
  for (const [name, payload] of Object.entries(invalid)) {
    it(`invalid body (${name}) -> 400, nothing inserted`, async () => {
      const { app, pool } = setup();
      const res = await post(app, await kit.admin(), payload);
      assert.equal(res.statusCode, 400);
      assert.equal(res.json().error.code, 'VALIDATION_FAILED');
      assert.equal(pool.calls.length, 0);
    });
  }

  it('the token is checked before the body (no validation hints for strangers)', async () => {
    const res = await post(setup().app, undefined, { nonsense: true });
    assert.equal(res.statusCode, 401);
  });
});

describe('GET /api/partner/catalog', () => {
  const ROWS = [
    { id: 'kb-01', name: 'Mechanical Keyboard', description: 'secret-ish detail', price_cents: '8999', currency: 'USD' },
  ];
  const partnerSetup = () => setup({ handler: () => ({ rows: ROWS }) });
  const get = (app, token) =>
    app.inject({ url: '/api/partner/catalog', headers: token ? { authorization: `Bearer ${token}` } : {} });

  it('a partner token with shop/partner.read gets the feed', async () => {
    const res = await get(partnerSetup().app, await kit.partner());
    assert.equal(res.statusCode, 200);
    const body = res.json();
    assert.deepEqual(body.items, [{ id: 'kb-01', name: 'Mechanical Keyboard', priceCents: 8999, currency: 'USD' }]);
    assert.ok(!Number.isNaN(Date.parse(body.generatedAt)));
    assert.doesNotMatch(res.body, /description|secret-ish/, 'only the fields in the contract');
  });

  it('shares the cached product list', async () => {
    const { app } = partnerSetup();
    await get(app, await kit.partner());
    await settle();
    assert.equal((await get(app, await kit.partner())).headers['x-cache'], 'HIT');
  });

  it('no token -> 401; a customer token (no partner scope) -> 403', async () => {
    const { app } = partnerSetup();
    assert.equal((await get(app)).statusCode, 401);
    assert.equal((await get(app, await kit.customer())).statusCode, 403);
  });
});

describe('keys fetched from a real JWKS URL', () => {
  it('verifies tokens with keys served over HTTP, and 503s when the URL is down', async () => {
    const port = await freePort();
    const jwks = http.createServer((req, res) => {
      res.setHeader('content-type', 'application/json');
      res.end(JSON.stringify({ keys: [kit.jwk] }));
    });
    await new Promise((r) => jwks.listen(port, '127.0.0.1', r));
    try {
      const app = buildApp({
        config: testConfig({ JWT_JWKS_URL: `http://127.0.0.1:${port}/jwks` }),
        pool: fakePool(() => ({ rows: [CREATED_ROW] })),
        state: { ready: true },
        logStream: logCapture().stream,
      });
      assert.equal((await post(app, await kit.admin())).statusCode, 201);
    } finally {
      await new Promise((r) => jwks.close(r));
    }

    const app = buildApp({
      config: testConfig({ JWT_JWKS_URL: `http://127.0.0.1:${await freePort()}/jwks` }),
      pool: fakePool(),
      state: { ready: true },
      logStream: logCapture().stream,
    });
    assert.equal((await post(app, await kit.admin())).statusCode, 503);
  });
});
