# Progress

> **Resuming? Read this file first.** Then check reality (`git status` in both repos, and whether AWS staging is actually up) before trusting it.
> **Every session ends by updating:** the Snapshot, the ticked tasks, the Session log and, above all, **AWS staging state**.

## Snapshot

| Field | Value |
|---|---|
| **Current phase** | Phase 2 done (2026-12-01); checkpoint questions asked, waiting for Oggy's answers |
| **Next task** | Oggy answers the Phase 2 checkpoint questions; then Phase 3: P3.1 kind cluster. From now on code changes go through a PR (the gates run there); docs-only commits may go straight to main |
| **AWS staging state** | **DOWN** (never created) |
| **Persistent AWS stack (bootstrap)** | not created |
| **Spend so far** | $0 |
| **Last updated** | 2026-12-01 (Phase 2: pr.yml gates, CodeQL, Dependabot, demo PR: every planted problem caught) |

## Values to fill in (non-secret; never put secrets here)

| Item | Value / where it's stored |
|---|---|
| GitHub owner (`<OWNER>`) | `adil-khan-723` (commits use the GitHub noreply email) |
| App repo | https://github.com/adil-khan-723/devsecops-shop (public) |
| GitOps repo | https://github.com/adil-khan-723/devsecops-shop-gitops (public) |
| AWS account ID | not here (public repo). GitHub variable `AWS_ACCOUNT_ID` and local `terraform.tfvars` |
| AWS SSO profile | `shop-admin` (P4.1) |
| Oggy's IP for the EKS endpoint | not here. Local `terraform.tfvars` / GitHub variable |
| Budget alert email | not here. Local `terraform.tfvars` / GitHub secret |
| Tool versions chosen | pinned in `scripts/install-tools.sh` (`--list`); see the decision log |

## Task checklist

Legend: `[ ]` todo · `[~]` in progress · `[x]` done · `[-]` skipped (with reason)

**Phase 0: Foundations** (done 2026-11-29; checkpoint: Q2 partly right, Q1 and Q3 corrected, see LEARNING_NOTES misconceptions)
- [x] P0.1 install tools (all 11 at pinned versions in `~/.local/bin`, verified 2026-11-29)
- [x] P0.2 create repos + local git (both public on GitHub; commits use the noreply email; GitHub defaults confirmed: secret scanning + push protection enabled)
- [-] P0.3 repo rulesets and security settings (skipped 2026-11-29: Oggy's decision, GitHub repos stay at defaults)
- [-] P0.4 skeletons (folded into later tasks: `.gitignore` done in P0.2, `.dockerignore` → P1.9, `.env.example` → P1.8, README → P8.1. Folders appear with their first file, because Git doesn't track empty folders)
- [x] P0.5 pre-commit hooks (gitleaks + file hygiene, SHA-pinned; `run --all-files` passes; fake AWS key commit blocked)

**Phase 1: App on docker-compose** (done 2026-12-01; checkpoint: Q1 half right, Q2 partly right, Q3 and Q4 taught (DROP as orders_app shown failing live; Grafana request-ID walk-through), see LEARNING_NOTES misconceptions)
- [x] P1.1 OpenAPI contract (`api/openapi.yaml` public, 7 routes; `api/internal.yaml` internal, 4 routes. Parsed with yq, all `$ref`s resolve. A full spec validator via `pipx run` was blocked by the permission check; add an OpenAPI lint step to `pr.yml` in P2.1)
- [x] P1.2 payments (Go): `/internal/charge` (deterministic, so idempotent without state), health/ready/metrics, JSON logs, request ID, graceful shutdown, `healthcheck` subcommand. 93.8% test coverage, race-free. (P1.5's shared behaviour is done here except OTel tracing)
- [x] P1.3 products (Node) (done 2026-11-29: steps 0 Node in installer · 1 skeleton · 2 Postgres + Flyway (V1 table, V2 20 products) + GET routes · 3 Redis cache-aside (60 s, `X-Cache`, fail-open) · 4 JWT verification + admin `POST /api/products` (cache cleared, audit log) · 5 partner feed. `npm test` 121 unit tests, `npm run test:integration` 141 incl. real Postgres + Redis, 98.7% lines)
- [x] P1.4 orders (Python) (done 2026-11-30: FastAPI on Python 3.15.2 via uv; idempotent `POST /api/orders` (per-customer keys, request hash, pending-then-charge, race-safe), own-orders reads (others' = 404), JWT checks like products, payment outcomes 201/402/504/502 with the order kept. 108 unit + 17 real-Postgres tests, 97% lines. Cross-service check (payments + products + orders on real Postgres/Redis): 13/13, incl. one request ID in all three logs and the slow-payments 504)
- [x] P1.5 shared service behavior (done 2026-11-30: OpenTelemetry tracing in all three services (W3C traceparent, one trace across orders → products/payments, DB/Redis child spans, trace_id in logs, export only when `OTEL_EXPORTER_OTLP_ENDPOINT` is set); `DB_AUTH_MODE=iam` (token per new connection) + `DB_SSL_MODE=verify-full` in products and orders; payments JSON 404/405. Verified: all three exporting to grafana/otel-lgtm 0.41.2, Tempo finds the slow-payments trace by request ID with spans from all three; TLS tested against a TLS Postgres (right CA ok, wrong CA and wrong host refused))
- [x] P1.6 frontend (done 2026-11-30: React 19 + Vite 8 + TS 7 (strict); OIDC code + PKCE via oidc-client-ts; catalog/search, cart, checkout with Idempotency-Key retry rules, My Orders, order detail, admin add-product, request ID on every error; runtime `/config.json` (validated); History-API routing; no inline script/style; 57 tests; build = index.html + 2 hashed assets, ~90 KB gzipped JS, no source maps. Real login round-trip verified in Oggy's browser on 2026-12-01 with the P1.8 stack: oggy-customer and oggy-admin, an order placed and paid)
- [x] P1.7 DB bootstrap SQL (done 2026-11-29, early, because P1.3 step 2 needs real roles: `db/bootstrap/bootstrap.sql`. Tested: idempotent re-run, bad `auth_mode` and missing password fail with exit 3, `iam` mode with a stand-in `rds_iam` role removes all passwords. `scripts/with-test-deps.sh` runs it twice on every integration test run)
- [x] P1.8 docker-compose stack (done 2026-12-01: `local/` (docker-compose.yml, Caddyfile, idp.json, otel-collector.yaml, .env.example) written by Claude at Oggy's request, identical to the reference verified 2026-11-30; plus `scripts/local-secrets.sh`. Pre-checks: `compose config`, `caddy validate`, the collector's `validate`, JSON. On Oggy's machine: 13 containers (3 setup jobs exit 0, 6 healthy); Oggy's browser: PKCE login as oggy-customer → monitor ordered and paid, then oggy-admin (the customer's order → 404, by design). Flow checks through the edge: 35/35 (CSP, deep links, 404 shape, X-Cache, PKCE incl. wrong verifier refused, 401/403/201 on admin POST, idempotent replay, 409 key reuse, 422 unknown product, own-orders only, partner feed, one request ID in all three logs). Slow-payments demo: 504 after 3.1 s → Loki `| request_id = "…"` 6 lines from 3 services, one trace_id → Tempo 12 spans, payments 3001 ms. Re-running the setup jobs on existing data: exit 0)
- [x] P1.9 Dockerfiles hardened (payments done 2026-11-29, written by Oggy: hadolint clean, 20.7 MB, UID 65532, no shell, healthy in ~6 s, clean SIGTERM stop, Trivy 0 High/Critical; 28.6 MB after P1.5 tracing. **products done 2026-11-30**, written by Oggy: node:26.13.1-trixie-slim build stage, distroless nodejs26 runtime, `npm ci --omit=dev --ignore-scripts`, allowlist `.dockerignore`, healthy in ~7 s against real Postgres/Redis, exit 0, Trivy 0 fixable (2 unfixable base CVEs, see Known issues). **orders done 2026-11-30**, written by Oggy: debian:trixie-slim build stage with uv 0.13.10 installing standalone CPython 3.15.2 (pip/ensurepip/idlelib removed) + `uv sync --locked --no-dev`, distroless cc runtime, 346 MB, healthy in ~6 s over TLS verify-full, exit 0, Trivy 0 fixable. **frontend done 2026-11-30**, written by Claude at Oggy's request (Dockerfile + Caddyfile + .dockerignore): node build stage (`npm ci` with dev tools, type-check + Vite build), Caddy 2.11.9 binary on distroless static, 76 MB, CloudFront-equivalent cache/deep-link rules, works read-only with all capabilities dropped, exit 0; no HEALTHCHECK by design (nothing waits on it; Kubernetes probes /healthz))

**Phase 2: CI security gates** (done 2026-12-01; checkpoint asked, answers pending)
- [x] P2.1 pr.yml (done 2026-12-01, written by Claude at Oggy's request, merged via PR #2: tests for all four services; gitleaks (full history, redacted); semgrep p/default; trivy fs (vuln + secret + misconfig); checkov; per image hadolint + build (no push) + trivy image; squawk on changed migrations; redocly on both API contracts; actionlint + zizmor. Gate: fixable High/Critical (`--ignore-unfixed`) + `.trivyignore.yaml` (reason + expiry, the frontend's Caddy x/net CVE until 2027-01-31). SARIF to the Security tab, accepted findings filtered out. 24/24 green on PR #2, 0 open alerts. The scanners' first run led to fixes, see the decision log. **Not included:** dependency review (needs the dependency graph, off: see Known issues); tflint + `terraform validate` move to P4.8, when `infra/` exists; per-service path filters dropped)
- [x] P2.2 CodeQL (done 2026-12-01: `codeql.yml`, security-extended queries for JavaScript/TypeScript, Python, Go (autobuild with Go 1.27.4) and the workflows; on PRs, on main, weekly. 0 alerts)
- [-] P2.3 Scorecard (skipped 2026-11-29: it grades the repo settings we're leaving at defaults)
- [x] P2.4 Dependabot (done 2026-12-01: version updates for Actions, npm (products, frontend), uv, Go modules, the 4 Dockerfiles and the compose file; weekly, 7-day cooldown, minor/patch grouped, `build(deps)` commits. Config schema-checked; all 6 ecosystems ran on the first day. Terraform and the authorizer are added in Phases 4 and 6. Dependabot *alerts* stay off (repo defaults))
- [x] P2.5 workflow hardening (done 2026-12-01, built into pr.yml/codeql.yml: `permissions: {}` + per-job minimums, each one commented; actions pinned by SHA, tool images by digest; `persist-credentials: false`; no `pull_request_target`; no untrusted input in `run:`; fork PRs skip SARIF upload. zizmor finds nothing even in its pedantic mode)
- [-] P2.6 required checks (skipped 2026-11-29: needs a ruleset. PR checks still run and show red/green, but don't block a merge)
- [x] P2.7 demo PR (D6) (done 2026-12-01, PR #3, closed unmerged: fake key → gitleaks (+ semgrep); lodash 4.17.20 → trivy fs (CVE-2021-23337 + CVE-2026-4800) + trivy image; unprotected S3 bucket → checkov (7) + trivy misconfig (5 High); `CREATE INDEX` without `CONCURRENTLY` → squawk. The laptop hook blocked the key first; `--no-verify` on purpose. Side finding: both migration-history tests expected an exact list, fixed)

**Phase 3: Kubernetes locally**
- [ ] P3.1 kind cluster
- [ ] P3.2 GitOps repo structure + root app
- [ ] P3.3 shared Helm chart
- [ ] P3.4 app values + local overrides
- [ ] P3.5 PSA + NetworkPolicies
- [ ] P3.6 Kyverno + policies
- [ ] P3.7 monitoring stack
- [ ] P3.8 local auth and edge on kind
- [ ] P3.9 bootstrap-argocd + local-secrets scripts
- [ ] P3.10 GitOps validate workflow

**Phase 4: AWS infra (Terraform)**
- [ ] P4.1 AWS account hardening + SSO
- [ ] P4.2 bootstrap stack
- [ ] P4.3 network
- [ ] P4.4 EKS
- [ ] P4.5 data
- [ ] P4.6 ALB
- [ ] P4.7 staging root
- [ ] P4.8 infra workflow + plan on PR (also tflint + `terraform validate`, moved here from P2.1)
- [ ] P4.9 leftover check / aws-down
- [ ] P4.10 GitOps bot GitHub App

**Phase 5: Delivery to AWS**
- [ ] P5.1 main.yml supply chain
- [ ] P5.2 platform apps on staging
- [ ] P5.3 services in IAM mode
- [ ] P5.4 bootstrap + migration Jobs
- [ ] P5.5 TargetGroupBindings
- [ ] P5.6 bootstrap-argocd staging

**Phase 6: Front door**
- [ ] P6.1 Cognito
- [ ] P6.2 Lambda authorizer
- [ ] P6.3 API Gateway
- [ ] P6.4 WAF
- [ ] P6.5 CloudFront + S3
- [ ] P6.6 frontend deploy
- [ ] P6.7 smoke test

**Phase 7: Observability, DAST, demo**
- [ ] P7.1 monitoring on staging
- [ ] P7.2 request-ID correlation runbook
- [ ] P7.3 ZAP workflow
- [ ] P7.4 runbooks
- [ ] P7.5 demos D1–D12

**Phase 8: Polish**
- [ ] P8.1 README
- [ ] P8.2 design summary
- [ ] P8.3 final cleanup

## Demo results (D1–D12)
_Fill in during P7.5: date, pass/fail, notes._

## Decision log: changes during the build
_Initial decisions are in PROJECT_GOAL.md §13. Add new or changed decisions here: date, what, why, approved by Oggy._

| Date | Decision | Why |
|---|---|---|
| 2026-11-29 | **Local tool versions (P0.1):** aws-cli 2.42.5, terraform 1.17.2, kubectl 1.37.3, helm 4.3.2, kind 0.33.0 (default node v1.37.0), argocd 3.6.3, gh 2.106.0, yq 4.54.3, pre-commit 4.7.0, trivy 0.76.2, cosign 3.1.6. Already on the machine: Ubuntu 26.04, git 2.53, Docker 29.10 + Compose v5.8, Python 3.14 | Latest stable on 2026-11-29. EKS standard support is currently 1.37 and 1.36, so kubectl 1.37 is within the ±1 skew of both kind and EKS |
| 2026-11-29 | **Go image bases:** build `golang:1.27.4-trixie@sha256:430985542100b871e108ccc00e8dcc5eef08ca14ee5825e98ebf563d8ffec4ee`, runtime `gcr.io/distroless/static-debian13:nonroot@sha256:8ce6dd87e9823c5b48dcfb2c8604714ccb351ce59607327bcc4957448da279b5`. hadolint 2.15.1 (installer + pre-commit `hadolint` system hook, not `hadolint-docker`, which pulls `:latest`) | Reference image: 20.7 MB, UID 65532, no shell, 0 High/Critical CVEs |
| 2026-11-29 | **payments stack:** Go 1.27.4 (added to `install-tools.sh`, pinned + checksum), `prometheus/client_golang` v1.25.0 as the only direct dependency. Module `github.com/adil-khan-723/devsecops-shop/services/payments` | Latest stable. Stdlib HTTP (Go 1.22+ method routing) keeps dependencies minimal |
| 2026-11-29 | **GitHub repo hardening dropped (Oggy's decision):** no rulesets, no extra security settings; both repos stay at GitHub defaults. Skipped P0.3, P2.3 (Scorecard), P2.6 (required checks). DevSecOps focus = cloud, deployment and app CI/CD. Still in place: GitHub's own defaults for new public repos (secret scanning + push protection), PR checks (report only), the Trivy gate in `main.yml`, Kyverno signature enforcement | Oggy wants the effort on cloud, deployment and the pipeline, not on repo administration. Trade-off: a red PR can still be merged, so the deploy-side gates are what actually stop bad images |
| 2026-11-29 | **Working split changed (Oggy's request, refined the same day):** Oggy writes Dockerfiles, compose, CI/CD workflows, Terraform and all Kubernetes files himself, from a reference version Claude explains in chat; Claude then reviews his version. Claude does everything else: app code, repo/git work (commits, pushes, GitHub setup, pre-commit, Dependabot), docs and `scripts/` | Oggy wants to learn by writing the deployment parts himself and not deal with repo matters. Updated in CLAUDE.md and PROJECT_GOAL |
| 2026-11-29 | Tools install to `~/.local/bin` without sudo, with **SHA-256 hashes pinned in the script**. AWS CLI hash recorded after verifying its PGP signature (key FB5D…475C, expires 2027-07-01); Terraform's from a HashiCorp-signed SHA256SUMS | Same principle as SHA-pinning Actions: a re-tagged or tampered release (e.g. the Trivy compromise, March 2026) can't slip in. No sudo = least privilege |
| 2026-11-29 | **Node.js 26.13.1** (Active LTS "Lithium", security release of 2026-11-10; npm 11.20.0) added to `install-tools.sh`, installed under `~/.local/node`. Hash taken from `SHASUMS256.txt.asc` after verifying its GPG signature against `github.com/nodejs/release-keys` (signer 5BE8…D356) | Current Active LTS on 2026-11-29 (nodejs.org release index). Tested: fresh install, re-run skip, tampered-hash rejection |
| 2026-11-29 | **products stack:** Fastify 5.12.8 + prom-client 15.1.3 (both latest, exact versions, `npm audit` 0). ESM JavaScript, Node's built-in test runner. `.npmrc`: `save-exact`, `ignore-scripts`, `engine-strict`. Fastify's Ajv set to `removeAdditional: false`, `coerceTypes: false`; `text/plain` parser removed | Fastify validates bodies against JSON Schema (matches the contract) and logs JSON via pino. Its defaults would silently strip unknown fields and convert types, which contradicts the contract's `additionalProperties: false`. `ignore-scripts` blocks the install-script route npm worms use |
| 2026-11-29 | **Postgres 18.7** locally (`postgres:18.7-trixie@sha256:64c8b0d3…9328`), so RDS (P4.5) should be **18.x**, not 19. **Flyway 13.13.0** OSS (`flyway/flyway:13.13.0-alpine@sha256:ebea270d…c124`, telemetry off via `REDGATE_DISABLE_TELEMETRY`). **pg 8.23.1** | PG 19.0 is out, but on RDS only in the Preview Environment (announced 2026-11-23; preview DBs are deleted after 60 days), so 18 is the newest major RDS runs for real. Same major locally and on AWS |
| 2026-11-29 | **Redis 8.12.0** (`redis:8.12.0-trixie@sha256:56a17377…3fed`), client **`@redis/client` 6.4.0** (the core package; the `redis` meta-package adds bloom/json/search/time-series modules we don't use). Cache is **fail-open** and **not** in `/readyz`; offline queue disabled, 200 ms command timeout | Products can serve from Postgres when Redis is down, so a Redis outage must not take pods out of rotation. Without `disableOfflineQueue`, every request would hang while Redis is unreachable |
| 2026-11-29 | **Service-side JWT checks (products, and the same rules for orders):** `jose` 6.2.18; RS256 only; `iss` = `JWT_ISSUER`; `token_use` = `access`; `client_id` ∈ `JWT_CLIENT_IDS` (Cognito access tokens have no `aud`); 30 s clock tolerance; groups from `cognito:groups`. JWKS URL configurable separately from the issuer. 401 bad token / 403 missing group or scope / 503 IdP unreachable. Auth runs in `onRequest` | Defence in depth behind the gateway authorizers. Separate JWKS URL because in docker-compose the browser-facing issuer (`localhost`) isn't the address the container uses. Checking before body parsing avoids leaking validation details to unauthenticated callers |
| 2026-11-30 | **orders stack:** Python **3.15.2** (installed by uv; every dependency has 3.15 wheels), **uv 0.13.10** (added to `install-tools.sh`, hash cross-checked with GitHub's digest), FastAPI 0.165.0, uvicorn 0.55.0 (plain), psycopg 3.3.9 + pool 3.3.3, **httpx2 2.16.2** (not httpx), PyJWT 2.15.1, prometheus-client 0.26.0; pytest 9.2.0 + pytest-cov 7.1.0. `uv.lock`: 33 packages, all hashed; Trivy: 0 High/Critical | Python 3.15 is the current stable. httpx2 is what Starlette 1.10's TestClient now requires (plain httpx is deprecated there and still Beta), so one HTTP library for app and tests. httpx2 uses `truststore`: the runtime image needs CA certificates |
| 2026-11-30 | **orders rules:** Idempotency keys unique **per customer**; request body fingerprinted (SHA-256 of canonical JSON); order saved `pending` before charging; replays return the original answer; payments timeout 3 s → 504; uvicorn subclassed to drain on SIGTERM and exit 0 (stock uvicorn re-raises the signal → exit 143); FastAPI docs/OpenAPI endpoints disabled; auth as a dependency and the POST body parsed after it | Per-customer keys stop one customer replaying or colliding with another's order. Pending-first plus the UNIQUE constraint makes simultaneous retries safe (tested: 8 parallel → 1 order). Same shutdown behaviour and exit code as the other services |
| 2026-11-30 | **Tracing:** OpenTelemetry in all three services: Go otel 1.47.0; JS **3.x line** (api 1.10.0, sdk-trace/core/resources/context-async-hooks 3.1.1, exporter-trace-otlp-proto 0.301.2); Python 1.45.2. OTLP/HTTP, batched, only when `OTEL_EXPORTER_OTLP_ENDPOINT` is set (URL passed to the exporter explicitly); probes not traced; SQL text recorded, values never. Local backend: `grafana/otel-lgtm:0.41.2@sha256:79dbbe04…541e` (3.83 GB) | Vendor-neutral standard (design §5.15). JS moved to 3.x in Sept 2026 (sdk-trace-node/base merged into sdk-trace; processors take `{ exporter }`); mixing 2.x packages or the 2.x constructor silently drops spans |
| 2026-11-30 | **IAM DB auth + TLS:** `DB_AUTH_MODE=password|iam`, `DB_SSL_MODE=disable|verify-full`, `DB_SSL_ROOT_CERT_FILE`, `AWS_REGION`. iam requires verify-full and forbids any password setting. Token per new connection (pg password function / psycopg-pool kwargs callable). Signers: `@aws-sdk/rds-signer` 3.1181.0 (26 packages), `botocore` 1.44.15 (4 packages), loaded only in iam mode. Test Postgres runs TLS with a throwaway CA (cert for `localhost` only) | Design decision 10. RDS accepts IAM tokens only over TLS; verify-full (CA + hostname) stops a man-in-the-middle catching a token. Tokens live 15 min but pooled connections longer, so per-connection generation is required |
| 2026-11-30 | **frontend stack:** React 19.3.1, oidc-client-ts 3.5.0; dev: Vite 8.4.0, @vitejs/plugin-react 6.3.0, TypeScript 7.0.2, Vitest 5.1.2, Testing Library, jsdom 31. Settings from a runtime **`/config.json`** (not build-time env), validated at startup; `config/local.json` for dev, not in `dist/`. Tokens in sessionStorage. Own ~50-line router (History API) instead of a router library | One build artifact for every environment, like one image. Only 5 packages reach the browser. Runtime config means the staging deploy (P6.6) must upload a `config.json` generated from Terraform outputs alongside the build |
| 2026-11-30 | **payments: golang.org/x/net 0.59.0 → 0.63.0** (with x/sys 0.50.0, x/text 0.44.0) | CVE-2026-78661 and CVE-2026-78669 (High, DoS), pulled in transitively by the OTLP exporter → gRPC. Requiring the fixed version directly wins (Go picks the highest required version). Dependabot (P2.4) will do this automatically |
| 2026-11-30 | **orders image runtime: `gcr.io/distroless/cc-debian13:nonroot` + a uv-installed standalone CPython 3.15.2 (pip, ensurepip, idlelib removed)**, not `python:3.15.2-slim` and not distroless/python3 | distroless/python3 is Debian's Python 3.13.5 (not what we test). Measured on the same app: python-slim runtime = shell + pip/apt, 59 High/Critical (6 fixable); distroless cc + standalone Python = no shell, no pip, 2 High (0 fixable, the same unreachable libssl pair as products). Verified: HTTPS out (truststore + system CAs), TLS verify-full to Postgres (TLSv1.3), healthy in ~6 s, exit 0 |
| 2026-11-30 | **frontend image: Caddy 2.11.9 (`caddy:2.11.9-alpine@sha256:003a9780…36f0`, binary only) on distroless static**, serving `dist/` with CloudFront's rules (deep links → index.html for extensionless paths, `/assets/*` immutable 1 year, `index.html` no-cache, `config.json` no-store and mounted at runtime, errors no-store). Not nginx-unprivileged | No shell (nginx-alpine has one), same config language as the local edge, 76 MB. Tested read-only, all capabilities dropped, no-new-privileges. Caddy's file capability is `cap_net_bind_service=p` (no effective bit), so it starts under those restrictions: no extra stage needed. Local-only image |
| 2026-11-30 | **Local stack (P1.8):** mock IdP = `ghcr.io/navikt/mock-oauth2-server:7.0.2@sha256:95966a61…4202`, issuer `http://localhost:8080/auth` (edge forwards `/auth/*` unchanged; containers fetch keys from `http://idp:8080/auth/jwks`), users mapped by login name (`oggy-admin` → group admin, anyone else → customer; client credentials → partner scope). Edge = `caddy:2.11.9-alpine` as non-root, read-only, the only port besides Grafana, both on 127.0.0.1; it sets a fresh X-Request-Id per API request and the CSP for app pages. Logs → Loki by `otel/opentelemetry-collector-contrib:0.166.0@sha256:3e18fe04…ad7f` reading Docker's json-file logs (runs as root, local only). Secrets as 0644 files in a 0700 git-ignored folder | Mirrors staging (CloudFront/API Gateway/Cognito/collector) closely enough that local results mean something; the otel-lgtm Grafana allows anonymous admin, so nothing is published beyond the laptop |
| 2026-11-29 | **products data rules:** product list sorted by `lower(name) COLLATE "C"`; DB password via `DB_PASSWORD_FILE` (preferred) or `DB_PASSWORD`, never both; app connects as `products_app` only; Flyway history table revoked from the app role (`afterMigrate.sql`) | OS-locale collation sorted differently from what tests expected and can change with OS/glibc upgrades; byte order is identical everywhere. Files keep secrets out of `docker inspect` and `/proc/*/environ`. Default privileges would otherwise let the app rewrite migration history |
| 2026-12-01 | **CI tool versions (P2.1/P2.2):** checkout 7.0.1, setup-go 7.1.0, setup-node 7.1.0, setup-uv 10.4.0, codeql-action 4.39.5, upload via the same; images by digest: gitleaks 8.30.1 (same as pre-commit), semgrep 1.187.0, checkov 3.4.12, redocly/cli 2.86.0, actionlint 1.7.12, zizmor 1.33.1; binaries via `install-tools.sh` (hash-checked): trivy 0.76.2, hadolint 2.15.1, squawk 2.74.0 (new). Runner `ubuntu-26.04` (pinned, not `-latest`; `.github/actionlint.yaml` declares the label actionlint 1.7.12 doesn't know yet) | Latest stable on 2026-12-01. Same trivy/hadolint as the laptop. dependency-review-action 5.0.1 was tried and removed (see Known issues) |
| 2026-12-01 | **Trivy gate policy (was an open question):** fail on fixable High/Critical only (`--ignore-unfixed`); accepted risks in `.trivyignore.yaml`, scoped (CVE + purl + path) with a statement and an `expired_at` | Unfixable base-image CVEs (Debian libssl, `fix_deferred`) would otherwise block every image. Expiry makes the gate fail again so the acceptance gets re-checked. Tested both ways |
| 2026-12-01 | **Supply-chain cooldown 7 days:** npm `min-release-age=7` (products, frontend), uv `exclude-newer = "7 days"` (orders), Dependabot `cooldown: 7`. Re-lock under the rule: uvicorn 0.55.0 → 0.54.0 (3 days old), botocore 1.44.15 → 1.44.10, coverage 7.18.0 → 7.17.5 (dev). orders 148 tests pass, incl. clean SIGTERM | semgrep's first run flagged the missing cooldowns. Malicious releases are usually pulled within days. Lockfile installs (`npm ci`, `uv sync --locked`) are unaffected |
| 2026-12-01 | **API contract secure by default:** global `security: userToken`, the two public catalog routes opt out with `security: []`; `maxItems` on every response array; products list capped at 100 rows (`LIMIT $n`), also the partner feed | checkov/redocly findings. A forgotten `security:` on a new route now means protected, not public (API Gateway is built from this file in P6.3). Unbounded list = OWASP API4 |
| 2026-12-01 | **Dropped from P2.1:** per-service path filters (all jobs run on every PR, about 3 minutes in parallel, free on public repos; no extra action or diff script); dependency review (needs the dependency graph). tflint + `terraform validate` moved to P4.8 | Simpler workflow with fewer moving parts; trivy fs already gates vulnerable dependencies |
| 2026-12-01 | **Working practice:** code changes now go through a PR so the gates run; docs-only commits may still go straight to main | Without rulesets (P0.3/P2.6 skipped) nothing forces this, so it's a habit, not a control |

## Known issues / open questions
- **Resolved 2026-12-01: Trivy gate policy** → `--ignore-unfixed` + `.trivyignore.yaml` (decision log). Still true: products/orders images carry 2 unfixable libssl Highs (`fix_deferred`, unreachable), and the frontend image's Caddy has go-jose CVE-2026-116587 (no fix) plus x/net CVE-2026-78661 (accepted until 2027-01-31: upgrade Caddy when a release ships x/net ≥ 0.62.0).
- **Dependency graph is off (found 2026-12-01):** GitHub's dependency review API answers 403 and the SBOM endpoint 404, so `actions/dependency-review-action` can't run. Turning it on is a repo setting (Settings → Advanced Security → Dependency graph), which Oggy chose to keep at defaults (P0.3). Oggy's call: enable it and Claude adds the job back (8 lines), or leave it; trivy fs already gates vulnerable dependencies.
- **squawk has never run on the laptop:** downloading and running its binary locally was blocked by the permission check (2026-12-01). It runs in CI only, installed by `install-tools.sh` with the pinned hash (verified on the runner). `scripts/install-tools.sh squawk` installs it locally if wanted.
- **SonarQube (asked 2026-11-29):** not in the design. Proposed option: SonarQube Cloud (free for public repos), CI-based analysis in `pr.yml` as a required quality-gate check, with coverage from our unit tests. It would add a second Actions secret (`SONAR_TOKEN`). This is a design change: it needs Oggy's decision, then a decision-log entry and a new task in Phase 2.

## Session log
_Newest first. One short entry per session: date, what was done, where we stopped, the AWS state at the end._

- **2026-12-01 (build session 5):** Oggy asked Claude to do all of Phase 2. Step 1 reference verified on a throwaway PR (#1, closed), then everything built: pr.yml (12 kinds of check), codeql.yml, dependabot.yml, `.trivyignore.yaml`, `redocly.yaml`, squawk in `install-tools.sh`. First scanner run found real things, all fixed before merging: no supply-chain cooldown (added; uvicorn/botocore stepped back), SQL built with f-strings (constants now), unbounded product list (capped at 100), contract public-by-default (flipped). PR #2: 24/24 green, merged (4 commits). Dependency review dropped (dependency graph off). Demo PR #3: all four planted problems caught, closed. Migration-history tests made tolerant of new migrations. Phase 2 checkpoint asked. Local stack still running. AWS: nothing created.

- **2026-11-30 → 12-01 (build session 4):** Oggy wrote the products and orders Dockerfiles from references (review caught a missing HEALTHCHECK and `.dockerignore`, and stale VS Code tabs overwriting files); Claude wrote the frontend Dockerfile/Caddyfile and then the `local/` compose files at Oggy's request. P1.9 and P1.8 done, so Phase 1 is complete. Oggy ran the stack and used the shop in his browser (first real PKCE login); 35/35 flow checks and the slow-payments Grafana demo passed on his machine. Taught: exec-form ENTRYPOINT, HEALTHCHECK, allowlist `.dockerignore`, file capabilities, compose ordering/secrets/`$$`/127.0.0.1 ports, why someone else's order is a 404. Phase 1 checkpoint: Q1 half right (Trivy = prevent, not contain), Q2 partly right (why verify the signature again), Q3 and Q4 taught. Stopped at: P2.1 `pr.yml`. Local stack left running (stop: `docker compose -f local/docker-compose.yml down`). AWS: nothing created.

- **2026-11-30 (build session 3):** Oggy asked Claude to build all remaining Phase 1 application code in one go. Done and pushed: P1.3 steps 3–5 (Redis cache, JWT + admin POST, partner feed), P1.4 orders (Python 3.15 via uv), P1.5 (OpenTelemetry in all three services, IAM DB auth + TLS verify-full, payments JSON 404/405), P1.6 frontend (React + PKCE). Verified across services: payments + products + orders on real Postgres/Redis 13/13; traces in grafana/otel-lgtm with Tempo finding the slow-payments trace by request ID across all three services. Caught along the way: Fastify validates before preHandler (auth moved to onRequest), OTel JS 3.x silently dropping spans with the 2.x constructor, uvicorn exiting 143 on SIGTERM, httpx deprecated in Starlette (→ httpx2, checked for typo-squatting), 2 High CVEs in golang.org/x/net brought in transitively by the OTLP exporter (upgraded; Trivy 0 everywhere). Oggy's payments Dockerfile still passes unchanged (image 20.7 → 28.6 MB with tracing). Stopped at: references for Oggy's products/orders/frontend Dockerfiles and the compose file. AWS: nothing created.

- **2026-11-29 (build session 2):** Reality check OK (matched the doc). Re-verified the payments Dockerfile reference in a scratch copy (both base digests still resolve; all checks pass). Taught: Go vs Node/Python images, `/payments` is a file (misconception corrected), what's inside a static Go binary, distroless contents, `.dockerignore` "last match wins", `go.mod` vs `go.sum`. Oggy wrote the payments `Dockerfile` + `.dockerignore`. Review caught: files first written at the repo root (wrong build context), and a shortened digest copied from the chat (hadolint can't catch that; `docker build` did). Fixed, reviewed, committed. Stopped at: P1.3 products next. AWS: nothing created.
- **2026-11-29 (build session 1):** Reality check OK (no repos yet, matches the doc). P0.1: looked up current versions, verified the AWS CLI and Terraform signatures, wrote `scripts/install-tools.sh` (pinned versions + hashes, no sudo), tested it in a sandbox (fresh install, re-run skip, tampered-hash rejection). Oggy ran it: all 11 tools installed. Also: deployment walkthrough, SonarQube question (open), Trivy/SonarQube misconception corrected. Working split set (Oggy: Dockerfiles, CI/CD, Terraform, K8s; Claude: app code + repo/git). Repo hardening dropped (P0.3, P2.3, P2.6). Claude wrote pre-commit config, made first commits, created both repos and pushed. All Phase 0 done-checks pass. Phase 0 checkpoint answered (corrections in LEARNING_NOTES). P1.1 API contract written. P1.2 payments written and pushed (Go + hadolint added to installer, pinned). Payments Dockerfile reference taught and tested. Stopped at: Oggy writing the payments Dockerfile, in a separate chat; go one step at a time. AWS: nothing created.

- **2026-11-28 → 29:** Questionnaire and teaching sessions (architecture, gateway, credentials, DB/migrations, CDN). Design agreed. Docs written: PROJECT_GOAL, BUILD_PLAN, PROGRESS, LEARNING_NOTES. No code yet. AWS: nothing created.
