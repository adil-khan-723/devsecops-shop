// Configuration: everything the service reads from its environment.
//
// Invalid values stop the service at startup ("fail fast"). A typo in a
// manifest then shows up as a crash loop with a clear message, instead of odd
// behaviour hours later. An empty variable counts as "not set" (default used).

const LOG_LEVELS = ['debug', 'info', 'warn', 'error'];
const MAX_DRAIN_SECONDS = 60;

export class ConfigError extends Error {}

/**
 * @param {Record<string, string | undefined>} env  process.env, or a plain object in tests
 */
export function loadConfig(env = process.env) {
  const cfg = {
    port: 8080, //                PORT
    logLevel: 'info', //          LOG_LEVEL: debug | info | warn | error
    shutdownDrainSeconds: 3, //   SHUTDOWN_DRAIN_SECONDS: report "not ready" this long before stopping
  };

  if (env.PORT) {
    cfg.port = intInRange('PORT', env.PORT, 1, 65535);
  }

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

  return Object.freeze(cfg);
}

function intInRange(name, raw, min, max) {
  // Digits only: Number() alone would accept "1e3", " 80" or "0x50".
  const n = /^\d+$/.test(raw) ? Number(raw) : NaN;
  if (!(n >= min && n <= max)) {
    throw new ConfigError(`${name} must be ${min}-${max}, got "${raw}"`);
  }
  return n;
}
