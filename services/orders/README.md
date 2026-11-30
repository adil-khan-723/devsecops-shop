# orders

Orders service (Python 3.15, FastAPI). Customers place orders and see their own orders. Contract: [`api/openapi.yaml`](../../api/openapi.yaml) (tag `orders`) and [`api/internal.yaml`](../../api/internal.yaml) (health and metrics).

> **Status:** complete for Phase 1 (P1.4 + P1.5: tracing, IAM database auth, TLS).

## Routes
| Route | Who | What |
|---|---|---|
| `POST /api/orders` | scope `shop/orders.write` | Place an order. Requires an `Idempotency-Key` header (a fresh UUID per new order) |
| `GET /api/orders?limit=` | scope `shop/orders.read` | My orders, newest first (`limit` 1–100, default 20) |
| `GET /api/orders/{id}` | scope `shop/orders.read` | One of my orders. Someone else's order is a 404, like one that doesn't exist |
| `GET /healthz` / `/readyz` / `/metrics` | platform | Liveness / readiness (checks Postgres) / Prometheus |

`python -m app healthcheck` calls `/readyz` locally and exits 0 or 1 (for a Docker `HEALTHCHECK` without curl).

## Placing an order
1. **Same Idempotency-Key as before?** Same body → the stored result again, with `Idempotent-Replayed: true` (a retry never charges twice). Different body → `409 IDEMPOTENCY_CONFLICT`. Keys are per customer.
2. **Prices come from products** (`GET /api/products/{id}`), never from the client. Unknown product → `422 UNKNOWN_PRODUCT`; products slow/broken → `504`/`502`, nothing saved.
3. **Saved as `pending` before charging**, so two simultaneous retries can't both create an order (the database's unique key decides).
4. **Charged by payments** (`POST /internal/charge`, 3 s timeout):

| Payment result | Order status | Answer |
|---|---|---|
| approved | `paid` | `201` + the order |
| declined | `payment_declined` | `402 PAYMENT_DECLINED` |
| too slow | `payment_error` | `504 PAYMENT_TIMEOUT` |
| failed | `payment_error` | `502 PAYMENT_ERROR` |

The order is kept in every case, so "My Orders" shows what happened. `X-Request-Id` is passed on to products and payments (one ID across all three services' logs); the user's token is not (neither needs it).

## Configuration (environment variables)
| Variable | Default | Meaning |
|---|---|---|
| `PORT` | `8080` | Listen port |
| `LOG_LEVEL` | `info` | `debug`, `info`, `warn`, `error` |
| `SHUTDOWN_DRAIN_SECONDS` | `3` | After SIGTERM, report "not ready" this long before stopping (0–60) |
| `DB_HOST` / `DB_PORT` / `DB_NAME` / `DB_USER` | `localhost` / `5432` / `orders` / `orders_app` | Postgres; the app role, never the owner |
| `DB_PASSWORD_FILE` / `DB_PASSWORD` | | The password: a file (preferred, a mounted secret) or the value. Exactly one (password mode) |
| `DB_AUTH_MODE` | `password` | `password` (local) or `iam` (AWS RDS: no password; a 15-minute IAM token per new connection from the pod's identity; needs `AWS_REGION` and `verify-full`; a password setting is then an error) |
| `DB_SSL_MODE` | `disable` | `disable` or `verify-full`: TLS, and the certificate must be signed by `DB_SSL_ROOT_CERT_FILE` **and** be for `DB_HOST` |
| `DB_SSL_ROOT_CERT_FILE` | | `verify-full`: the CA bundle (on AWS, the RDS one) |
| `AWS_REGION` | | `iam` mode: the region the token is signed for |
| `OTEL_EXPORTER_OTLP_ENDPOINT` | (unset = traces not sent) | Where to send traces, e.g. `http://otel-lgtm:4318`. Every request still gets a trace ID in its logs |
| `JWT_ISSUER` | **required** | Token issuer; must equal the token's `iss` |
| `JWT_JWKS_URL` | `<issuer>/.well-known/jwks.json` | The IdP's public keys |
| `JWT_CLIENT_IDS` | **required** | Comma-separated app clients whose tokens are accepted |
| `PRODUCTS_URL` / `PAYMENTS_URL` | `http://products:8080` / `http://payments:8080` | The other services |
| `PRODUCTS_TIMEOUT_MS` / `PAYMENTS_TIMEOUT_MS` | `2000` / `3000` | How long to wait for them (100–30000) |

Invalid values stop the service at startup with a clear message. It starts even if Postgres is down; `/readyz` says "not ready" until it's reachable.

## Tracing
A server span per request (continuing the caller's `traceparent`); the calls to products and payments are child spans that send `traceparent` on, so all three services land in **one trace**. Queries are spans too (SQL text only, never values); probes aren't traced. Every log line carries `trace_id` and `span_id`.

## Shared behaviour (same as products and payments)
JSON logs (`ts`, `level`, `service`, `msg`, `request_id`, `user_id`; uvicorn's and psycopg's own messages too), one `request` line per request, validated `X-Request-Id`, the contract's `Error` shape everywhere (FastAPI's default 422 is replaced by 400), strict input (unknown fields and type conversions rejected, JSON only, 64 KiB max), no `/docs` or `/openapi.json`, three-step graceful shutdown with exit 0 (stock uvicorn would re-raise SIGTERM and exit 143).

## Database
- [`migrations/`](migrations/), plain SQL run by Flyway as `orders_owner`: `V1` creates `orders` and `order_items`, with `CHECK` constraints for the contract's rules (including `line_total = unit_price × quantity`). `afterMigrate.sql` keeps the app role away from Flyway's history table.
- Roles and databases: [`db/bootstrap/bootstrap.sql`](../../db/bootstrap/bootstrap.sql). As `orders_app` the service can't `DROP`, `DELETE`, `TRUNCATE`, `CREATE` or `ALTER` (tested).

## Develop
Needs `uv` (from `scripts/install-tools.sh`); uv installs the pinned Python 3.15.2 itself.
```bash
uv sync                                    # install exactly what uv.lock says (with hashes)
uv run pytest                              # unit tests (database tests are skipped)
../../scripts/with-test-deps.sh orders bash -c 'cd services/orders && uv run pytest --cov'   # all tests, real Postgres
uv run python -m app                       # run (needs the variables above)
```
