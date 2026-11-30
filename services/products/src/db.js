// The Postgres connection pool.
//
// A pool keeps a few connections open and lends one to each query, instead of
// connecting (TCP + TLS + login, several milliseconds) for every request.

import pg from 'pg';

/**
 * @param {ReturnType<typeof import('./config.js').loadConfig>['db']} db
 * @param {object} [opts]
 * @param {() => Promise<string>} [opts.iamToken]  DB_AUTH_MODE=iam: makes a fresh token (see iam.js)
 */
export function createPool(db, { iamToken } = {}) {
  if (db.authMode === 'iam' && !iamToken) throw new Error('DB_AUTH_MODE=iam needs an IAM token source');
  return new pg.Pool({
    host: db.host,
    port: db.port,
    database: db.database,
    user: db.user,
    // A function is called for EVERY new connection: an IAM token lives 15
    // minutes, while pooled connections can live longer, so each connection
    // gets its own fresh token. (Open connections stay valid after that.)
    password: db.authMode === 'iam' ? iamToken : db.password,
    // verify-full: the certificate must be signed by our CA (the RDS bundle)
    // AND be for db.host. node-postgres checks the host name itself.
    ssl: db.sslMode === 'verify-full' ? { ca: db.sslRootCert, rejectUnauthorized: true } : false,
    application_name: 'products', // shows up in pg_stat_activity: who is connected
    max: 10, //                      connections per replica (RDS t4g.micro allows ~80 in total)
    connectionTimeoutMillis: 3000, // fail fast when the database is unreachable
    idleTimeoutMillis: 30_000, //     close connections unused for 30 s
    statement_timeout: 5000, //       the server cancels any query running > 5 s
  });
}
