// The Postgres connection pool.
//
// A pool keeps a few connections open and lends one to each query, instead of
// connecting (TCP + TLS + login, several milliseconds) for every request.

import pg from 'pg';

/** @param {ReturnType<typeof import('./config.js').loadConfig>['db']} db */
export function createPool(db) {
  return new pg.Pool({
    host: db.host,
    port: db.port,
    database: db.database,
    user: db.user,
    password: db.password,
    application_name: 'products', // shows up in pg_stat_activity: who is connected
    max: 10, //                      connections per replica (RDS t4g.micro allows ~80 in total)
    connectionTimeoutMillis: 3000, // fail fast when the database is unreachable
    idleTimeoutMillis: 30_000, //     close connections unused for 30 s
    statement_timeout: 5000, //       the server cancels any query running > 5 s
  });
}
