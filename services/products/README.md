# products

Product catalog service (Node.js 26 LTS, Fastify). Public reads, admin writes, and a partner catalog feed. Contract: [`api/openapi.yaml`](../../api/openapi.yaml) (public routes, under `/api`) and [`api/internal.yaml`](../../api/internal.yaml) (health and metrics).

> **Status (P1.3, step 3 of 5):** shared behaviour, Postgres (Flyway migrations, 20 seed products), the public read routes and the Redis cache. Next: JWT checks + `POST /api/products`, the partner feed.

## Routes
| Route | Purpose |
|---|---|
| `GET /api/products` | List products, sorted by name. `?q=` searches names (case-insensitive, max 64 chars) |
| `GET /api/products/{id}` | One product, or 404 `NOT_FOUND` |
| `GET /healthz` | Liveness: the process is running (never checks the database) |
| `GET /readyz` | Readiness: send me traffic (503 while starting, shutting down, or while Postgres doesn't answer within 1 s) |
| `GET /metrics` | Prometheus metrics |

`node src/main.js healthcheck` calls `/readyz` locally and exits 0 or 1, for a Docker `HEALTHCHECK` in an image without curl.

## Configuration (environment variables)
| Variable | Default | Meaning |
|---|---|---|
| `PORT` | `8080` | Listen port |
| `LOG_LEVEL` | `info` | `debug`, `info`, `warn`, `error` |
| `SHUTDOWN_DRAIN_SECONDS` | `3` | After SIGTERM, report "not ready" this long before stopping (0–60) |
| `DB_HOST` | `localhost` | Postgres host |
| `DB_PORT` | `5432` | Postgres port |
| `DB_NAME` | `products` | Database |
| `DB_USER` | `products_app` | The app role (SELECT/INSERT/UPDATE only), never the owner |
| `DB_PASSWORD_FILE` | | **Preferred:** path to a file holding the password (a mounted secret) |
| `DB_PASSWORD` | | The password itself. Set exactly one of these two |
| `REDIS_HOST` | (unset = no cache) | Redis host. When set, a Redis password is required |
| `REDIS_PORT` | `6379` | Redis port |
| `REDIS_PASSWORD_FILE` / `REDIS_PASSWORD` | | The Redis password, same rules as the database password |
| `CACHE_TTL_SECONDS` | `60` | How long cached reads live (1–3600) |

Invalid values stop the service at startup with a clear error. The service starts even if Postgres is down; `/readyz` reports "not ready" until it's reachable. (IAM tokens and TLS for RDS come in P1.5/P5.3.)

## Cache (Redis)
- **Cache-aside:** `GET /api/products` (without `?q=`) and `GET /api/products/{id}` look in Redis first; on a miss they read Postgres and store the answer for 60 s. "Not found" is never cached. The `X-Cache` response header says `HIT`, `MISS` or `BYPASS` (search, or no Redis configured).
- **Fails open:** if Redis is down or slow (200 ms limit), reads go to Postgres and the outage is logged once. Redis is **not** part of `/readyz`.
- Metric: `products_cache_operations_total{op,result}` (hit rate = hit / (hit + miss)).

## Database
- **Schema:** [`migrations/`](migrations/), plain SQL run by Flyway as `products_owner`. `V1` creates the table (with `CHECK` constraints matching the contract), `V2` seeds 20 products, and `afterMigrate.sql` keeps the app role away from Flyway's history table. **Never edit a migration that has run;** add a new `V<n>__*.sql`.
- **Roles and databases:** [`db/bootstrap/bootstrap.sql`](../../db/bootstrap/bootstrap.sql).
- **Least privilege, tested:** as `products_app` the service can't `DROP`, `DELETE`, `TRUNCATE`, `CREATE` or `ALTER`, can't touch the migration history, and `orders_app` can't even connect to this database (`test/db.test.js`).

## Behaviour shared with the other services
- **Logs:** one JSON line per event on stdout (`ts`, `level`, `service`, `msg`, `request_id` …), one `request` line per request. Probes log at `debug`.
- **Request ID:** `X-Request-Id` is reused if it looks like an ID (`[A-Za-z0-9._-]{1,128}`), otherwise a UUID is generated. It's echoed in every response and every log line.
- **Errors:** always `{"error": {"code", "message", "requestId"}}`. A crash returns `500 INTERNAL` with no details; the details go to the log.
- **Strict input:** JSON only (other content types get 415), at most 64 KiB, and unknown fields or wrong types are **rejected** with 400 (Fastify's defaults would silently drop or convert them).

## Develop
```bash
npm ci                    # install exactly what package-lock.json says
npm test                  # unit tests (database tests are skipped)
npm run test:integration  # all tests, against a throwaway Postgres + Redis (needs Docker)
npm run test:coverage     # unit tests + coverage report
npm start                 # run on :8080
curl -s localhost:8080/readyz
```

`.npmrc` pins exact versions on `npm install` and **blocks dependency install scripts** (`ignore-scripts=true`), which is how npm supply-chain worms spread.
