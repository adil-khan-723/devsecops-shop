# products

Product catalog service (Node.js 26 LTS, Fastify). Public reads, admin writes, and a partner catalog feed. Contract: [`api/openapi.yaml`](../../api/openapi.yaml) (public routes, under `/api`) and [`api/internal.yaml`](../../api/internal.yaml) (health and metrics).

> **Status (P1.3, step 1 of 5):** the skeleton with the shared behaviour (config, JSON logs, request ID, error format, health/ready/metrics, graceful shutdown). The product routes, Postgres, Redis, JWT checks and the partner feed come in the next steps.

## Routes
| Route | Purpose |
|---|---|
| `GET /healthz` | Liveness: the process is running |
| `GET /readyz` | Readiness: send me traffic (503 while starting or shutting down) |
| `GET /metrics` | Prometheus metrics |

`node src/main.js healthcheck` calls `/readyz` locally and exits 0 or 1, for a Docker `HEALTHCHECK` in an image without curl.

## Configuration (environment variables)
| Variable | Default | Meaning |
|---|---|---|
| `PORT` | `8080` | Listen port |
| `LOG_LEVEL` | `info` | `debug`, `info`, `warn`, `error` |
| `SHUTDOWN_DRAIN_SECONDS` | `3` | After SIGTERM, report "not ready" this long before stopping (0–60) |

Invalid values stop the service at startup with a clear error.

## Behaviour shared with the other services
- **Logs:** one JSON line per event on stdout (`ts`, `level`, `service`, `msg`, `request_id` …), one `request` line per request. Probes log at `debug`.
- **Request ID:** `X-Request-Id` is reused if it looks like an ID (`[A-Za-z0-9._-]{1,128}`), otherwise a UUID is generated. It's echoed in every response and every log line.
- **Errors:** always `{"error": {"code", "message", "requestId"}}`. A crash returns `500 INTERNAL` with no details; the details go to the log.
- **Strict input:** JSON only (other content types get 415), at most 64 KiB, and unknown fields or wrong types are **rejected** with 400 (Fastify's defaults would silently drop or convert them).

## Develop
```bash
npm ci                    # install exactly what package-lock.json says
npm test                  # tests
npm run test:coverage     # tests + coverage report
npm start                 # run on :8080
curl -s localhost:8080/readyz
```

`.npmrc` pins exact versions on `npm install` and **blocks dependency install scripts** (`ignore-scripts=true`), which is how npm supply-chain worms spread.
