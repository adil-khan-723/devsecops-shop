# products

Product catalog service (Node.js 26 LTS, Fastify). Public reads, admin writes, and a partner catalog feed. Contract: [`api/openapi.yaml`](../../api/openapi.yaml) (public routes, under `/api`) and [`api/internal.yaml`](../../api/internal.yaml) (health and metrics).

> **Status:** complete for Phase 1 (P1.3 + P1.5: tracing, IAM database auth, TLS).

## Routes
| Route | Purpose |
|---|---|
| `GET /api/products` | List products, sorted by name. `?q=` searches names (case-insensitive, max 64 chars) |
| `GET /api/products/{id}` | One product, or 404 `NOT_FOUND` |
| `POST /api/products` | **Admin only** (group `admin`). Adds a product: 201 + `Location`, 409 `PRODUCT_EXISTS` if the ID is taken. Clears the cache |
| `GET /api/partner/catalog` | **Partner systems** (scope `shop/partner.read`, a client-credentials token). `{items: [{id, name, priceCents, currency}], generatedAt}` |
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
| `DB_PASSWORD` | | The password itself. Set exactly one of these two (password mode) |
| `DB_AUTH_MODE` | `password` | `password` (local) or `iam` (AWS RDS: no password; a 15-minute IAM token per new connection from the pod's identity; needs `AWS_REGION` and `verify-full`; a password setting is then an error) |
| `DB_SSL_MODE` | `disable` | `disable` or `verify-full`: TLS, and the certificate must be signed by `DB_SSL_ROOT_CERT_FILE` **and** be for `DB_HOST` |
| `DB_SSL_ROOT_CERT_FILE` | | `verify-full`: the CA bundle (on AWS, the RDS one) |
| `AWS_REGION` | | `iam` mode: the region the token is signed for |
| `OTEL_EXPORTER_OTLP_ENDPOINT` | (unset = traces not sent) | Where to send traces, e.g. `http://otel-lgtm:4318`. Every request still gets a trace ID in its logs |
| `REDIS_HOST` | (unset = no cache) | Redis host. When set, a Redis password is required |
| `REDIS_PORT` | `6379` | Redis port |
| `REDIS_PASSWORD_FILE` / `REDIS_PASSWORD` | | The Redis password, same rules as the database password |
| `CACHE_TTL_SECONDS` | `60` | How long cached reads live (1–3600) |
| `JWT_ISSUER` | **required** | Token issuer; must equal the token's `iss` exactly |
| `JWT_JWKS_URL` | `<issuer>/.well-known/jwks.json` | Where the IdP's public keys are (set it when the service reaches the IdP by another address than the browser) |
| `JWT_CLIENT_IDS` | **required** | Comma-separated app client IDs whose tokens are accepted |

Invalid values stop the service at startup with a clear error. The service starts even if Postgres is down; `/readyz` reports "not ready" until it's reachable.

## Tracing
A server span per request (continuing the caller's `traceparent`), with child spans for every Postgres query and Redis call; probes aren't traced. Every log line of a request carries `trace_id` and `span_id`. SQL text is recorded, values never.

## Tokens
The gateway checks tokens first; the service checks them **again** (defence in depth). A valid token is a Cognito-style **access** token: RS256 signature from a key at the JWKS URL, `iss` = `JWT_ISSUER`, not expired (30 s clock tolerance), `token_use: access`, `client_id` in `JWT_CLIENT_IDS`. Admin routes also need `admin` in `cognito:groups`; the partner feed needs the `shop/partner.read` scope.

| Answer | When |
|---|---|
| 401 `UNAUTHORIZED` | no token, or a bad one (the exact reason is only logged) |
| 403 `FORBIDDEN` | valid token, missing group or scope |
| 503 `AUTH_UNAVAILABLE` | the identity provider's keys can't be fetched (not the caller's fault, so not 401) |

The check runs in `onRequest`, before the body is parsed: callers without a token never see validation details. Every log line after the check carries `user_id`; adding a product writes a `product created` audit line.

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
