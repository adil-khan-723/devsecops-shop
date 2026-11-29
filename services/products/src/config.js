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
    db: {
      host: env.DB_HOST || 'localhost', //     DB_HOST
      port: 5432, //                           DB_PORT
      database: env.DB_NAME || 'products', //  DB_NAME
      user: env.DB_USER || 'products_app', //  DB_USER: the app role, never the owner
      password: secret(env, 'DB_PASSWORD'), // DB_PASSWORD_FILE (preferred) or DB_PASSWORD
    },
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

  if (env.DB_PORT) {
    cfg.db.port = intInRange('DB_PORT', env.DB_PORT, 1, 65535);
  }

  if (env.REDIS_PORT && cfg.redis) {
    cfg.redis.port = intInRange('REDIS_PORT', env.REDIS_PORT, 1, 65535);
  }

  if (env.CACHE_TTL_SECONDS) {
    cfg.cacheTtlSeconds = intInRange('CACHE_TTL_SECONDS', env.CACHE_TTL_SECONDS, 1, 3600);
  }

  Object.freeze(cfg.db);
  if (cfg.redis) Object.freeze(cfg.redis);
  return Object.freeze(cfg);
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
