// Logging: one JSON object per line on stdout, with the same field names as
// the other services (ts, level, service, msg, request_id ...), so Loki/Grafana
// can search all services the same way.
//
// Fastify's built-in logger is pino; these are its options.

/**
 * @param {string} level  debug | info | warn | error
 * @param {import('node:stream').Writable} [stream]  where to write (tests capture it)
 */
export function loggerOptions(level, stream) {
  return {
    level,
    base: { service: 'products' }, // replaces pino's default pid + hostname
    messageKey: 'msg',
    timestamp: () => `,"ts":"${new Date().toISOString()}"`,
    formatters: {
      level: (label) => ({ level: label }), // "info" instead of pino's number 30
    },
    // Defense in depth: if anything ever logs request headers, tokens and
    // cookies are masked. Credentials must never reach the logs.
    redact: {
      paths: ['req.headers.authorization', 'req.headers.cookie', 'req.headers["x-api-key"]'],
      censor: '[redacted]',
    },
    ...(stream && { stream }),
  };
}
