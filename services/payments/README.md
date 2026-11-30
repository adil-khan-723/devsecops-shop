# payments

Mock payment service (Go, standard library + Prometheus client). **Internal only**: orders calls it; it's never exposed through API Gateway. Contract: [`api/internal.yaml`](../../api/internal.yaml).

It keeps no state. The same `orderId` always gets the same `chargeId` and the same answer, so a retried charge can't charge twice.

## Routes
| Route | Purpose |
|---|---|
| `POST /internal/charge` | Approve or decline a charge |
| `GET /healthz` | Liveness: the process is running |
| `GET /readyz` | Readiness: send me traffic (503 while shutting down) |
| `GET /metrics` | Prometheus metrics |

`payments healthcheck` (a subcommand) calls `/readyz` locally and exits 0 or 1, for a Docker `HEALTHCHECK` in an image with no shell or curl.

## Configuration (environment variables)
| Variable | Default | Meaning |
|---|---|---|
| `PORT` | `8080` | Listen port |
| `LOG_LEVEL` | `info` | `debug`, `info`, `warn`, `error` |
| `PAYMENTS_LATENCY_MS` | `0` | Extra delay per charge, 0–30000 (demo: slow dependency) |
| `PAYMENTS_FAILURE_RATE` | `0` | Share of charges that fail with 503, 0.0–1.0 (demo: flaky provider) |
| `PAYMENTS_DECLINE_ABOVE_CENTS` | `500000` | Charges above this are declined (`insufficient_funds`) |
| `SHUTDOWN_DRAIN_SECONDS` | `3` | After SIGTERM, report "not ready" this long before stopping |
| `OTEL_EXPORTER_OTLP_ENDPOINT` | (unset = traces not sent) | Where to send traces, e.g. `http://otel-lgtm:4318`. Each request's span continues orders' trace; log lines carry `trace_id` |

Invalid values stop the service at startup with a clear error.

## Develop
```bash
go test -race -cover ./...     # tests
go run .                       # run on :8080
curl -s -X POST localhost:8080/internal/charge \
  -d '{"orderId":"3f2b1c4e-8a9d-4e5f-b6a7-1c2d3e4f5a6b","amountCents":2599,"currency":"USD","customerId":"oggy-customer"}'
```
