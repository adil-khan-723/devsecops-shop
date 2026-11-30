import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, it } from 'node:test';
import { ConfigError, loadConfig, parsePort } from '../src/config.js';

// The settings without a default.
const AUTH = { JWT_ISSUER: 'https://issuer.test/pool', JWT_CLIENT_IDS: 'frontend-client' };
const PW = { ...AUTH, DB_PASSWORD: 'pw' };

describe('loadConfig', () => {
  it('uses defaults for everything except the password', () => {
    const cfg = loadConfig(PW);
    assert.equal(cfg.port, 8080);
    assert.equal(cfg.logLevel, 'info');
    assert.equal(cfg.shutdownDrainSeconds, 3);
    assert.deepEqual({ ...cfg.db }, {
      host: 'localhost',
      port: 5432,
      database: 'products',
      user: 'products_app',
      authMode: 'password',
      password: 'pw',
      region: null,
      sslMode: 'disable',
      sslRootCert: null,
    });
  });

  it('treats empty variables as not set', () => {
    const cfg = loadConfig({ ...PW, PORT: '', LOG_LEVEL: '', SHUTDOWN_DRAIN_SECONDS: '', DB_HOST: '', DB_PORT: '' });
    assert.equal(cfg.port, 8080);
    assert.equal(cfg.logLevel, 'info');
    assert.equal(cfg.shutdownDrainSeconds, 3);
    assert.equal(cfg.db.host, 'localhost');
    assert.equal(cfg.db.port, 5432);
  });

  it('reads valid values', () => {
    const cfg = loadConfig({
      ...PW,
      PORT: '9090',
      LOG_LEVEL: 'DEBUG',
      SHUTDOWN_DRAIN_SECONDS: '0',
      DB_HOST: 'postgres',
      DB_PORT: '6543',
      DB_NAME: 'products_test',
      DB_USER: 'someone',
    });
    assert.equal(cfg.port, 9090);
    assert.equal(cfg.logLevel, 'debug');
    assert.equal(cfg.shutdownDrainSeconds, 0);
    assert.deepEqual(
      { host: cfg.db.host, port: cfg.db.port, database: cfg.db.database, user: cfg.db.user, password: cfg.db.password },
      { host: 'postgres', port: 6543, database: 'products_test', user: 'someone', password: 'pw' },
    );
  });

  it('is read-only, including the db section', () => {
    const cfg = loadConfig(PW);
    assert.throws(() => {
      cfg.port = 1;
    }, TypeError);
    assert.throws(() => {
      cfg.db.password = 'x';
    }, TypeError);
  });

  const invalid = [
    ['PORT', '0', /PORT must be 1-65535, got "0"/],
    ['PORT', '65536', /PORT must be 1-65535/],
    ['PORT', 'abc', /PORT must be 1-65535, got "abc"/],
    ['PORT', '80.5', /PORT must be 1-65535/],
    ['PORT', '1e3', /PORT must be 1-65535/],
    ['PORT', ' 80', /PORT must be 1-65535/],
    ['LOG_LEVEL', 'verbose', /LOG_LEVEL must be debug, info, warn or error, got "verbose"/],
    ['SHUTDOWN_DRAIN_SECONDS', '-1', /SHUTDOWN_DRAIN_SECONDS must be 0-60/],
    ['SHUTDOWN_DRAIN_SECONDS', '61', /SHUTDOWN_DRAIN_SECONDS must be 0-60, got "61"/],
    ['DB_PORT', '99999', /DB_PORT must be 1-65535, got "99999"/],
  ];
  for (const [name, value, message] of invalid) {
    it(`fails fast on ${name}=${JSON.stringify(value)}`, () => {
      assert.throws(() => loadConfig({ ...PW, [name]: value }), (err) => err instanceof ConfigError && message.test(err.message));
    });
  }
});

describe('the database password (a secret)', () => {
  const dir = mkdtempSync(join(tmpdir(), 'products-config-'));
  const file = (name, content) => {
    const path = join(dir, name);
    writeFileSync(path, content);
    return path;
  };

  it('is required', () => {
    assert.throws(() => loadConfig(AUTH), /DB_PASSWORD_FILE or DB_PASSWORD must be set/);
  });

  it('can come from a file, like a mounted Kubernetes/Docker secret', () => {
    const cfg = loadConfig({ ...AUTH, DB_PASSWORD_FILE: file('pw1', 's3cret\n') });
    assert.equal(cfg.db.password, 's3cret', 'one trailing newline is removed');
  });

  it('keeps everything else in the file exactly', () => {
    assert.equal(loadConfig({ ...AUTH, DB_PASSWORD_FILE: file('pw2', ' a b \n\n') }).db.password, ' a b \n');
  });

  it('rejects setting both, so it is never unclear which one is used', () => {
    assert.throws(
      () => loadConfig({ ...AUTH, DB_PASSWORD: 'x', DB_PASSWORD_FILE: file('pw3', 'y') }),
      /set DB_PASSWORD_FILE or DB_PASSWORD, not both/,
    );
  });

  it('fails clearly when the file is missing or empty', () => {
    assert.throws(() => loadConfig({ ...AUTH, DB_PASSWORD_FILE: join(dir, 'nope') }), /DB_PASSWORD_FILE: cannot read ".*nope" \(ENOENT\)/);
    assert.throws(() => loadConfig({ ...AUTH, DB_PASSWORD_FILE: file('empty', '\n') }), /DB_PASSWORD_FILE: ".*empty" is empty/);
  });

  it('never appears in the error messages', () => {
    try {
      loadConfig({ DB_PASSWORD: 'hunter2', PORT: 'bad' });
      assert.fail('should have thrown');
    } catch (err) {
      assert.doesNotMatch(err.message, /hunter2/);
    }
  });
});

describe('database auth and TLS modes', () => {
  const dir = mkdtempSync(join(tmpdir(), 'products-tls-'));
  const ca = join(dir, 'ca.pem');
  writeFileSync(ca, '-----BEGIN CERTIFICATE-----\nMIIB\n-----END CERTIFICATE-----\n');
  const IAM = { ...AUTH, DB_AUTH_MODE: 'iam', AWS_REGION: 'ap-south-1', DB_SSL_MODE: 'verify-full', DB_SSL_ROOT_CERT_FILE: ca };

  it('password mode with TLS', () => {
    const { db } = loadConfig({ ...PW, DB_SSL_MODE: 'verify-full', DB_SSL_ROOT_CERT_FILE: ca });
    assert.equal(db.sslMode, 'verify-full');
    assert.match(db.sslRootCert, /BEGIN CERTIFICATE/);
  });

  it('iam mode: no password at all, a region, TLS', () => {
    const { db } = loadConfig(IAM);
    assert.equal(db.authMode, 'iam');
    assert.equal(db.password, null);
    assert.equal(db.region, 'ap-south-1');
  });

  it('iam mode refuses a leftover password (nobody should think it is used)', () => {
    assert.throws(() => loadConfig({ ...IAM, DB_PASSWORD: 'x' }), /must not be set with DB_AUTH_MODE=iam/);
  });

  it('iam mode needs AWS_REGION and verify-full', () => {
    assert.throws(() => loadConfig({ ...IAM, AWS_REGION: '' }), /AWS_REGION must be set/);
    assert.throws(() => loadConfig({ ...IAM, DB_SSL_MODE: 'disable' }), /needs DB_SSL_MODE=verify-full/);
  });

  it('verify-full needs a readable PEM CA file', () => {
    assert.throws(() => loadConfig({ ...PW, DB_SSL_MODE: 'verify-full' }), /DB_SSL_ROOT_CERT_FILE must be set/);
    assert.throws(() => loadConfig({ ...PW, DB_SSL_MODE: 'verify-full', DB_SSL_ROOT_CERT_FILE: join(dir, 'nope') }), /cannot read/);
    const notPem = join(dir, 'x.txt');
    writeFileSync(notPem, 'hello');
    assert.throws(() => loadConfig({ ...PW, DB_SSL_MODE: 'verify-full', DB_SSL_ROOT_CERT_FILE: notPem }), /not a PEM certificate/);
  });

  it('rejects unknown modes', () => {
    assert.throws(() => loadConfig({ ...PW, DB_AUTH_MODE: 'IAM' }), /DB_AUTH_MODE must be password or iam, got "IAM"/);
    assert.throws(() => loadConfig({ ...PW, DB_SSL_MODE: 'require' }), /DB_SSL_MODE must be disable or verify-full/);
  });
});

describe('the Redis cache settings', () => {
  it('no REDIS_HOST means no cache', () => {
    const cfg = loadConfig(PW);
    assert.equal(cfg.redis, null);
    assert.equal(cfg.cacheTtlSeconds, 60);
  });

  it('REDIS_HOST turns it on, and then a password is required', () => {
    assert.throws(() => loadConfig({ ...PW, REDIS_HOST: 'redis' }), /REDIS_PASSWORD_FILE or REDIS_PASSWORD must be set/);
    const cfg = loadConfig({ ...PW, REDIS_HOST: 'redis', REDIS_PASSWORD: 'r', REDIS_PORT: '6380', CACHE_TTL_SECONDS: '30' });
    assert.deepEqual({ ...cfg.redis }, { host: 'redis', port: 6380, password: 'r' });
    assert.equal(cfg.cacheTtlSeconds, 30);
    assert.throws(() => {
      cfg.redis.password = 'x';
    }, TypeError);
  });

  it('rejects a bad TTL or port', () => {
    assert.throws(() => loadConfig({ ...PW, CACHE_TTL_SECONDS: '0' }), /CACHE_TTL_SECONDS must be 1-3600/);
    assert.throws(() => loadConfig({ ...PW, CACHE_TTL_SECONDS: '3601' }), /CACHE_TTL_SECONDS must be 1-3600/);
    assert.throws(
      () => loadConfig({ ...PW, REDIS_HOST: 'r', REDIS_PASSWORD: 'p', REDIS_PORT: 'x' }),
      /REDIS_PORT must be 1-65535/,
    );
  });
});

describe('who issues the tokens we accept', () => {
  it('JWT_ISSUER and JWT_CLIENT_IDS are required', () => {
    assert.throws(() => loadConfig({ DB_PASSWORD: 'x', JWT_CLIENT_IDS: 'a' }), /JWT_ISSUER must be set/);
    assert.throws(() => loadConfig({ DB_PASSWORD: 'x', JWT_ISSUER: 'https://i.test' }), /JWT_CLIENT_IDS must list at least one/);
    assert.throws(() => loadConfig({ ...PW, JWT_CLIENT_IDS: ' , ' }), /JWT_CLIENT_IDS must list at least one/);
  });

  it("defaults the JWKS URL to Cognito's location", () => {
    assert.equal(loadConfig(PW).auth.jwksUrl, 'https://issuer.test/pool/.well-known/jwks.json');
    assert.equal(loadConfig({ ...PW, JWT_ISSUER: 'https://issuer.test/pool/' }).auth.jwksUrl, 'https://issuer.test/pool/.well-known/jwks.json');
  });

  it('takes an explicit JWKS URL and a list of client IDs', () => {
    const { auth } = loadConfig({ ...PW, JWT_JWKS_URL: 'http://idp:8080/default/jwks', JWT_CLIENT_IDS: 'frontend, partner' });
    assert.equal(auth.jwksUrl, 'http://idp:8080/default/jwks');
    assert.deepEqual([...auth.clientIds], ['frontend', 'partner']);
  });

  it('rejects anything that is not an http(s) URL', () => {
    for (const bad of ['not a url', 'ftp://x.test', 'file:///etc/passwd']) {
      assert.throws(() => loadConfig({ ...PW, JWT_ISSUER: bad }), /JWT_ISSUER must be an http\(s\) URL/);
      assert.throws(() => loadConfig({ ...PW, JWT_JWKS_URL: bad }), /JWT_JWKS_URL must be an http\(s\) URL/);
    }
  });
});

describe('parsePort (used by the healthcheck)', () => {
  it('needs no other settings, in particular no secrets', () => {
    assert.equal(parsePort({}), 8080);
    assert.equal(parsePort({ PORT: '9000' }), 9000);
    assert.throws(() => parsePort({ PORT: 'x' }), ConfigError);
  });
});
