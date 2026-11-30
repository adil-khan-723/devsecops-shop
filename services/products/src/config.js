// Configuration: everything the service reads from its environment.
//
// Invalid values stop the service at startup ("fail fast"). A typo in a
// manifest then shows up as a crash loop with a clear message, instead of odd
// behaviour hours later. An empty variable counts as "not set" (default used).

import { readFileSync } from 'node:fs';

const LOG_LEVELS = ['debug', 'info', 'warn', 'error'];
const MAX_DRAIN_SECONDS = 60;

export class ConfigError extends Error {}

/**
 * @param {Record<string, string | undefined>} env  process.env, or a plain object in tests
 */
export function loadConfig(env = process.env) {
  const cfg = {
    port: parsePort(env), //      PORT
    logLevel: 'info', //          LOG_LEVEL: debug | info | warn | error
    shutdownDrainSeconds: 3, //   SHUTDOWN_DRAIN_SECONDS: report "not ready" this long before stopping
    db: dbConfig(env),
    // REDIS_HOST unset = no cache (every read goes to Postgres). When set, a
    // password is required: our Redis always runs with one.
    redis: env.REDIS_HOST
      ? {
          host: env.REDIS_HOST,
          port: 6379, //                                 REDIS_PORT
          password: secret(env, 'REDIS_PASSWORD'), //    REDIS_PASSWORD_FILE (preferred) or REDIS_PASSWORD
        }
      : null,
    cacheTtlSeconds: 60, //                              CACHE_TTL_SECONDS (1-3600)
    auth: authConfig(env),
  };

  if (env.LOG_LEVEL) {
    const level = env.LOG_LEVEL.toLowerCase();
    if (!LOG_LEVELS.includes(level)) {
      throw new ConfigError(`LOG_LEVEL must be debug, info, warn or error, got "${env.LOG_LEVEL}"`);
    }
    cfg.logLevel = level;
  }

  if (env.SHUTDOWN_DRAIN_SECONDS) {
    cfg.shutdownDrainSeconds = intInRange('SHUTDOWN_DRAIN_SECONDS', env.SHUTDOWN_DRAIN_SECONDS, 0, MAX_DRAIN_SECONDS);
  }

  if (env.REDIS_PORT && cfg.redis) {
    cfg.redis.port = intInRange('REDIS_PORT', env.REDIS_PORT, 1, 65535);
  }

  if (env.CACHE_TTL_SECONDS) {
    cfg.cacheTtlSeconds = intInRange('CACHE_TTL_SECONDS', env.CACHE_TTL_SECONDS, 1, 3600);
  }

  Object.freeze(cfg.db);
  if (cfg.redis) Object.freeze(cfg.redis);
  Object.freeze(cfg.auth.clientIds);
  Object.freeze(cfg.auth);
  return Object.freeze(cfg);
}

/**
 * The database connection. The same image runs everywhere; only these change.
 *   DB_HOST, DB_PORT, DB_NAME, DB_USER   where, and as which role (the app role, never the owner)
 *   DB_AUTH_MODE   password (local, default): DB_PASSWORD_FILE or DB_PASSWORD
 *                  iam (AWS RDS): no password at all. A 15-minute IAM token is
 *                  made for every new connection from the pod's AWS identity.
 *                  Needs AWS_REGION and TLS.
 *   DB_SSL_MODE    disable (default) | verify-full: TLS, checking that the
 *                  server's certificate is signed by DB_SSL_ROOT_CERT_FILE (the
 *                  RDS CA bundle) AND is for DB_HOST. IAM tokens are only ever
 *                  sent over verify-full, so nobody in between can catch one.
 */
function dbConfig(env) {
  const authMode = env.DB_AUTH_MODE || 'password';
  if (authMode !== 'password' && authMode !== 'iam') {
    throw new ConfigError(`DB_AUTH_MODE must be password or iam, got "${authMode}"`);
  }
  const sslMode = env.DB_SSL_MODE || 'disable';
  if (sslMode !== 'disable' && sslMode !== 'verify-full') {
    throw new ConfigError(`DB_SSL_MODE must be disable or verify-full, got "${sslMode}"`);
  }

  const db = {
    host: env.DB_HOST || 'localhost',
    port: env.DB_PORT ? intInRange('DB_PORT', env.DB_PORT, 1, 65535) : 5432,
    database: env.DB_NAME || 'products',
    user: env.DB_USER || 'products_app',
    authMode,
    password: null,
    region: null,
    sslMode,
    sslRootCert: null,
  };

  if (authMode === 'iam') {
    // A leftover password would be silently ignored; refuse it so nobody
    // thinks it's in use (or forgets a secret that should be deleted).
    if (env.DB_PASSWORD || env.DB_PASSWORD_FILE) {
      throw new ConfigError('DB_PASSWORD/DB_PASSWORD_FILE must not be set with DB_AUTH_MODE=iam (there is no password)');
    }
    if (!env.AWS_REGION) throw new ConfigError('AWS_REGION must be set with DB_AUTH_MODE=iam');
    if (sslMode !== 'verify-full') throw new ConfigError('DB_AUTH_MODE=iam needs DB_SSL_MODE=verify-full');
    db.region = env.AWS_REGION;
  } else {
    db.password = secret(env, 'DB_PASSWORD');
  }

  if (sslMode === 'verify-full') {
    if (!env.DB_SSL_ROOT_CERT_FILE) throw new ConfigError('DB_SSL_ROOT_CERT_FILE must be set with DB_SSL_MODE=verify-full');
    try {
      db.sslRootCert = readFileSync(env.DB_SSL_ROOT_CERT_FILE, 'utf8');
    } catch (err) {
      throw new ConfigError(`DB_SSL_ROOT_CERT_FILE: cannot read "${env.DB_SSL_ROOT_CERT_FILE}" (${err.code})`);
    }
    if (!db.sslRootCert.includes('-----BEGIN CERTIFICATE-----')) {
      throw new ConfigError(`DB_SSL_ROOT_CERT_FILE: "${env.DB_SSL_ROOT_CERT_FILE}" is not a PEM certificate`);
    }
  }
  return db;
}

/**
 * Who issues the tokens we accept. The same image runs everywhere; only these
 * values change (Cognito on AWS, mock-oauth2-server locally).
 *   JWT_ISSUER      required. Must equal the token's "iss" exactly.
 *   JWT_JWKS_URL    where the public keys are. Default: Cognito's location,
 *                   <issuer>/.well-known/jwks.json. Set it when the service
 *                   reaches the IdP by a different address than the browser
 *                   does (docker-compose: "iss" is localhost, the service
 *                   fetches keys from the container name).
 *   JWT_CLIENT_IDS  required. Comma-separated app clients whose tokens we accept.
 */
function authConfig(env) {
  if (!env.JWT_ISSUER) throw new ConfigError('JWT_ISSUER must be set (the token issuer URL)');
  const issuer = url('JWT_ISSUER', env.JWT_ISSUER);
  const jwksUrl = env.JWT_JWKS_URL ? url('JWT_JWKS_URL', env.JWT_JWKS_URL) : `${issuer.replace(/\/$/, '')}/.well-known/jwks.json`;
  const clientIds = (env.JWT_CLIENT_IDS ?? '').split(',').map((s) => s.trim()).filter(Boolean);
  if (clientIds.length === 0) throw new ConfigError('JWT_CLIENT_IDS must list at least one app client ID');
  return { issuer, jwksUrl, clientIds };
}

function url(name, raw) {
  let parsed;
  try {
    parsed = new URL(raw);
  } catch {
    throw new ConfigError(`${name} must be an http(s) URL, got "${raw}"`);
  }
  if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') {
    throw new ConfigError(`${name} must be an http(s) URL, got "${raw}"`);
  }
  return raw;
}

/** Just PORT. The healthcheck needs nothing else (and no secrets). */
export function parsePort(env = process.env) {
  return env.PORT ? intInRange('PORT', env.PORT, 1, 65535) : 8080;
}

/**
 * A secret from <NAME>_FILE (a file path, e.g. a mounted Kubernetes or Docker
 * secret) or from <NAME> (the value itself). Files are preferred: environment
 * variables show up in `docker inspect`, in /proc/<pid>/environ and in every
 * child process. Setting both is an error, so it's never unclear which one wins.
 */
function secret(env, name) {
  const file = env[`${name}_FILE`];
  const value = env[name];
  if (file && value) {
    throw new ConfigError(`set ${name}_FILE or ${name}, not both`);
  }
  if (file) {
    let content;
    try {
      content = readFileSync(file, 'utf8');
    } catch (err) {
      throw new ConfigError(`${name}_FILE: cannot read "${file}" (${err.code})`);
    }
    const trimmed = content.replace(/\r?\n$/, ''); // `echo` adds a newline; keep everything else
    if (!trimmed) throw new ConfigError(`${name}_FILE: "${file}" is empty`);
    return trimmed;
  }
  if (value) return value;
  throw new ConfigError(`${name}_FILE or ${name} must be set`);
}

function intInRange(name, raw, min, max) {
  // Digits only: Number() alone would accept "1e3", " 80" or "0x50".
  const n = /^\d+$/.test(raw) ? Number(raw) : NaN;
  if (!(n >= min && n <= max)) {
    throw new ConfigError(`${name} must be ${min}-${max}, got "${raw}"`);
  }
  return n;
}
