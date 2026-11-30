// The pool's TLS and IAM-token wiring against a real Postgres with TLS on
// (scripts/with-test-deps.sh makes a throwaway CA; the certificate is valid
// for "localhost" only). Plain `npm test` skips this file.

import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { describe, it } from 'node:test';
import { createPool } from '../src/db.js';

const env = process.env;
const skip = env.TEST_DB_CA_FILE ? false : 'needs Postgres with TLS: run `npm run test:integration`';

const db = (overrides = {}) => ({
  host: 'localhost',
  port: Number(env.TEST_DB_PORT),
  database: 'products',
  user: 'products_app',
  authMode: 'password',
  password: env.PRODUCTS_APP_PASSWORD,
  region: null,
  sslMode: 'verify-full',
  sslRootCert: readFileSync(env.TEST_DB_CA_FILE ?? '/dev/null', 'utf8'),
  ...overrides,
});

async function tryQuery(config, opts) {
  const pool = createPool(config, opts);
  pool.on('error', () => {});
  try {
    const { rows } = await pool.query('SELECT ssl, version FROM pg_stat_ssl WHERE pid = pg_backend_pid()');
    return rows[0];
  } finally {
    await pool.end();
  }
}

describe('TLS to Postgres (verify-full, like RDS)', { skip }, () => {
  it('connects with the right CA and host name, over TLS 1.3', async () => {
    assert.deepEqual(await tryQuery(db()), { ssl: true, version: 'TLSv1.3' });
  });

  it('refuses a server whose certificate our CA did not sign', async () => {
    await assert.rejects(tryQuery(db({ sslRootCert: readFileSync(env.TEST_DB_WRONG_CA_FILE, 'utf8') })), /self-signed|unable to verify|certificate/i);
  });

  it('refuses a valid certificate issued for a different host name', async () => {
    // Same server, same CA, but we asked for "127.0.0.1" and the certificate says "localhost".
    await assert.rejects(tryQuery(db({ host: '127.0.0.1' })), /altnames|does not match|hostname/i);
  });
});

describe('IAM mode: a token per new connection', { skip }, () => {
  it('asks the token source for every connection the pool opens', async () => {
    let calls = 0;
    // Locally there's no RDS; the "token" is the real password, which proves
    // the pool sends whatever the source returns, fresh each time.
    const iamToken = async () => {
      calls += 1;
      return env.PRODUCTS_APP_PASSWORD;
    };
    const pool = createPool(db({ authMode: 'iam', password: null, region: 'ap-south-1' }), { iamToken });
    try {
      const clients = await Promise.all([pool.connect(), pool.connect(), pool.connect()]);
      clients.forEach((c) => c.release());
      assert.equal(calls, 3, 'three connections, three tokens');
      await pool.query('SELECT 1'); // reuses a pooled connection: no new token
      assert.equal(calls, 3);
    } finally {
      await pool.end();
    }
  });

  it('refuses to build an iam pool without a token source', () => {
    assert.throws(() => createPool(db({ authMode: 'iam', password: null })), /needs an IAM token source/);
  });
});
