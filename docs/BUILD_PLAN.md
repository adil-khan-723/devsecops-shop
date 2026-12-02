# Build Plan

How we build the project described in [PROJECT_GOAL.md](PROJECT_GOAL.md). Each phase lists: **goal → tasks (with IDs) → done-checks → what to teach → gotchas**. Task IDs (e.g. `P3.4`) are the same in [PROGRESS.md](PROGRESS.md).

**How to use this**
- Work in order. Each phase relies on the ones before it, except that Phase 2 (CI) can run alongside Phase 3.
- A phase is **done** only when all of its done-checks pass **and** Oggy can explain the phase's "teach" points.
- Phases 0–3 cost **$0**. Phases 4–7 need AWS. Group them into the two AWS sessions described in [§ AWS session runbook](#aws-session-runbook). **Write and `plan` everything before applying.**

---

## Conventions

| Topic | Convention |
|---|---|
| Names | AWS: `shop-staging-<thing>`. Secrets: `shop/staging/<name>`. K8s namespaces: `shop`, `argocd`, `external-secrets`, `kyverno`, `monitoring`, `kube-system` (LB controller) |
| Tags | `Project=devsecops-shop`, `Env=staging`, `ManagedBy=terraform` (provider `default_tags`) |
| Image tags | `sha-<7-char git sha>`; never `latest`. Kyverno pins tags to digests at admission |
| Versions | Use the **current stable/LTS at build time** (Node LTS, Python 3.x, Go, Terraform, providers, K8s standard support, charts). Record what was chosen in the PROGRESS.md decision log. Pin GitHub Actions by **commit SHA**, with a version comment |
| Git | Trunk-based: feature branch → PR → `main`. Conventional commits (`feat:`, `fix:`, `ci:`, `infra:`, `docs:`). Claude commits or pushes only when Oggy asks |
| Placeholders | `<OWNER>` = Oggy's GitHub username (record it in PROGRESS.md). Oggy's IP and email live only in GitHub variables or a git-ignored `terraform.tfvars`. The AWS account ID too, except in the GitOps repo, where it is part of image names and ARNs (decision 23) |
| Ports | products `8081`, orders `8082`, payments `8083`; services listen on 8080 inside containers. Local edge `8080`, Grafana `3000` |
| Logging | JSON to stdout: `ts, level, service, msg, request_id, trace_id, span_id, user_id` |

---

## Phase 0: Foundations (local, $0)

**Goal:** tools installed, both repos created and protected, skeletons with pre-commit hooks.

| ID | Task |
|---|---|
| P0.1 | `scripts/install-tools.sh`: aws cli v2, terraform, kubectl, helm, kind, argocd, gh, jq, yq, pre-commit, (optional) trivy, cosign. Docker and git are already installed |
| P0.2 | Create GitHub repos `<OWNER>/devsecops-shop` and `<OWNER>/devsecops-shop-gitops` (public). `git init` the local folders and connect them to the remotes |
| ~~P0.3~~ | **Skipped (2026-11-29, Oggy's decision):** GitHub repos stay at defaults (no rulesets or extra security settings) |
| ~~P0.4~~ | **Folded into later tasks:** `.gitignore` (done in P0.2), `.dockerignore` (P1.9), `.env.example` (P1.8), `README.md` (P8.1) |
| P0.5 | `.pre-commit-config.yaml`: gitleaks + file-hygiene hooks, pinned by commit SHA. `pre-commit install`. The other hooks are added together with the files they check: hadolint (P1.9), actionlint (P2.1), terraform fmt + tflint (P4.2) |

**Done when**
- `pre-commit run --all-files` passes.
- A test commit containing a fake AWS key is **blocked**.
- Both repos exist on GitHub.

**Teach:** what pre-commit hooks are; why secrets must be blocked before they enter Git history.

**Gotchas**
- Gitleaks can flag the docs' example values. Use an allowlist in `.gitleaks.toml` for doc examples only.
- On a public repo, never commit `terraform.tfvars`, `.env` or kubeconfig files.

---

## Phase 1: Application, running locally with docker-compose ($0)

**Goal:** the whole shop runs on the laptop. Oggy can log in, order, and trace a request.

| ID | Task |
|---|---|
| P1.1 | `api/openapi.yaml`: the public contract for every gateway route in PROJECT_GOAL §5.1. `api/internal.yaml`: the in-cluster routes (`/internal/charge`, health, metrics) |
| P1.2 | **payments** (Go): `POST /internal/charge`, `/healthz`, `/readyz`, `/metrics`. Env vars `PAYMENTS_LATENCY_MS` and `PAYMENTS_FAILURE_RATE`. Distroless image, non-root. Unit tests |
| P1.3 | **products** (Node): CRUD per the contract, Redis cache (60s TTL, cleared on write), JWT verification (issuer from env), admin check from the groups claim, partner catalog endpoint, Flyway migrations + seed data (~20 products). Tests |
| P1.4 | **orders** (Python FastAPI): create (idempotency key; calls products for prices, then payments) and list/get (own orders only, by JWT `sub`). Migrations. Tests |
| P1.5 | Shared service behavior, the same in all three: `DB_AUTH_MODE=iam|password`; OTel SDK (traces over OTLP, trace context propagated); JSON logs with `request_id` / `trace_id`; `X-Request-Id` read, generated if missing, and echoed in responses; graceful shutdown |
| P1.6 | **frontend** (React/Vite/TS): OIDC login (PKCE), catalog, cart, checkout, My Orders, admin "add product", request ID shown on errors. Config: issuer, client ID, API base `/api` |
| P1.7 | `db/bootstrap/bootstrap.sql`: idempotent creation of the databases, `<svc>_owner` / `<svc>_app` roles and default privileges. Two modes: password locally, `GRANT rds_iam` on AWS |
| P1.8 | `local/docker-compose.yml`: postgres, redis, db-bootstrap, flyway migrations (products, orders), payments, products, orders, frontend, `mock-oauth2-server` (users `oggy-customer`, `oggy-admin` with groups), Caddy local edge (`/` → frontend, `/api/*` → services), `grafana/otel-lgtm` |
| P1.9 | Dockerfiles: multi-stage, pinned base images, non-root `USER`, no secrets in layers, `HEALTHCHECK` where useful. Hadolint clean |

**Done when**
- `docker compose up` works. At `http://localhost:8080`, log in as **oggy-customer** and place an order.
- `POST /api/products` as a customer → 403. As admin → 201.
- `PAYMENTS_LATENCY_MS=5000` makes the order fail with a request ID. Searching that ID in Grafana (`localhost:3000`) finds logs → trace → the slow payments span.
- All unit tests pass.

**Teach:**
- Container images and layers; multi-stage builds; why non-root and distroless.
- What an SPA build produces.
- JWT verification in the services (defense in depth).
- Database roles and least privilege; Flyway and the schema-history table.
- Traces, logs and metrics, and how `request_id` ties them together.

**Gotchas**
- `CREATE DATABASE` can't run inside a transaction or a `DO` block. Use psql `\gexec`.
- PostgreSQL 15+ has no default `CREATE` privilege on `public`. Make `<svc>_owner` the database owner.
- Money is stored as integer cents.
- The mock OIDC issuer URL must be reachable both from the browser and from the containers, so use one consistent hostname.

---

## Phase 2: CI pipeline, PR security gates (GitHub, $0)

**Goal:** every PR runs the full shift-left toolchain. Results appear in the Security tab.

| ID | Task |
|---|---|
| P2.1 | `pr.yml`, with jobs: gitleaks; semgrep (SARIF); trivy fs (SCA + secrets + misconfig, `--ignore-unfixed` gate on CRITICAL/HIGH); dependency-review; checkov + trivy config + tflint + `terraform validate` (on `infra/`); hadolint; squawk (changed `migrations/*.sql`); unit tests per service (path filters); docker build + trivy image (no push); actionlint + zizmor |
| P2.2 | `codeql.yml` for JavaScript/TypeScript, Python and Go |
| ~~P2.3~~ | **Skipped (2026-11-29):** OpenSSF Scorecard grades repo settings, which stay at defaults |
| P2.4 | `.github/dependabot.yml`: github-actions, npm (frontend, products, authorizer), pip, gomod, docker, terraform |
| P2.5 | Workflow hardening: top-level `permissions: {}` with per-job minimums; SHA-pinned actions; no `pull_request_target`; untrusted input never interpolated into `run:` |
| ~~P2.6~~ | **Skipped (2026-11-29):** no ruleset, so checks report but don't block merges |
| P2.7 | **Demo PR (D6):** plant a fake secret, an old vulnerable library, an unencrypted S3 bucket and `CREATE INDEX` without `CONCURRENTLY`. Show that each one is caught. Then close the PR without merging |

**Done when**
- A clean PR is green.
- The demo PR fails, with each finding visible in the PR checks and the Security tab.

**Teach:**
- SAST vs SCA vs IaC scanning vs DAST.
- SARIF.
- Why the gates are "fixable Critical/High".
- `.trivyignore` with reason and expiry.
- Workflow security: script injection, `permissions`, SHA pinning.

**Gotchas**
- Code scanning is free only on public repos.
- Fork PRs get a read-only token and no secrets, which is good. Don't work around it.
- Checkov skips must be inline (`#checkov:skip=CKV_...:reason`), never global.

---

## Phase 3: Kubernetes locally (kind + Argo CD + GitOps, $0)

**Goal:** the same app runs on a local cluster, deployed **only** by Argo CD from the GitOps repo, with the platform's security and observability.

| ID | Task |
|---|---|
| P3.1 | `local/kind-config.yaml` (1 control-plane + 2 workers). Confirm NetworkPolicy enforcement works on kind; if not, install Calico |
| P3.2 | GitOps repo structure (PROJECT_GOAL §12) + `bootstrap/root-app.yaml` (app-of-apps) + sync waves |
| P3.3 | Plain manifests per service in `apps/<service>/` with **staging values**, identical on kind and staging (decision 22): Deployment (restricted securityContext, read-only root filesystem, probes, resources, topology spread, `envFrom: shop-settings`, the ECR image name with `IfNotPresent`), Service, ServiceAccount; PDB, NetworkPolicy, migration Job PreSync hook and ServiceMonitor as their tasks come. payments first (switch Oggy's file to staging values), then products, orders |
| P3.4 | `envs/local/`: `shop-settings` ConfigMap (local values), in-cluster postgres (official image StatefulSet, 1 Gi PVC from kind's `standard` StorageClass, headless Service; decided 2026-12-02 instead of emptyDir so data survives restarts); `apps/redis`; db images (decision 24, Oggy writes the Dockerfiles): `db/bootstrap/Dockerfile`, `services/<svc>/migrations/Dockerfile`; `apps/db-bootstrap` Job + migration Jobs; `scripts/kind-load.sh` (Claude): builds each image, tags it with the exact name in its manifest, `kind load`s it |
| P3.5 | Namespace `shop` labeled with PSA `restricted`. Default-deny NetworkPolicies plus the allow matrix (PROJECT_GOAL §5.14) |
| P3.6 | Kyverno + policies: verify images (Audit locally), restrict registries for `shop`, disallow `latest`, require limits. Kyverno CLI tests in `validate.yml` |
| P3.7 | Monitoring: kube-prometheus-stack (Grafana with data-source links), Loki, Tempo, OTel Collector (OTLP traces → Tempo; container logs → Loki). Ephemeral storage |
| P3.8 | Local auth and edge on kind: mock-oauth2-server + a Caddy local-edge Deployment (dev only), reached via `kubectl port-forward` |
| P3.9 | `scripts/bootstrap-argocd.sh <env>`: installs Argo CD from its official install manifest (pinned version), applies the root app, prints how to get the initial password. `scripts/local-secrets.sh` |
| P3.10 | GitOps repo `validate.yml`: kubeconform, Kubescape, Kyverno CLI tests |

**Done when**
- All Argo CD apps are **Synced/Healthy**.
- Changing replicas in Git applies them. `kubectl edit` gets **reverted** (self-heal).
- From a debug pod in `shop`, curling payments from a products pod **times out**; from orders it works.
- A pod with `runAsUser: 0` is **rejected** by PSA.
- An image using `:latest` is reported by Kyverno.
- The request-ID → trace → logs demo works in Grafana.

**Teach:**
- Pods, Deployments, Services; probes; PDBs.
- One set of manifests everywhere: what can and can't be identical between kind and EKS; settings via ConfigMap + `envFrom`; `kind load` + `IfNotPresent`.
- Argo CD: sync, waves, hooks, self-heal, prune, app-of-apps.
- PSA levels; NetworkPolicy default-deny.
- Admission control (Kyverno).
- The OTel Collector pipeline.

**Gotchas**
- **Don't use Bitnami charts or images** (their catalog changed in 2025).
- Promtail is end-of-life, so use the OTel Collector for logs.
- kind images need `kind load docker-image` under exactly the name and tag in the manifest, or the node tries ECR and fails with `ErrImagePull`.
- An Argo CD hook Job needs `hook-delete-policy` or re-syncs will conflict.
- Monitoring namespaces need `privileged` or `baseline` PSA (the collector reads host logs). Only `shop` is `restricted`.

---

## Phase 4: AWS infrastructure with Terraform (first AWS spend)

**Goal:** persistent bootstrap stack, then the staging network, EKS, data and ALB, all from code, with plans on PRs.

| ID | Task |
|---|---|
| P4.1 | AWS account hardening (manual, one time): root MFA, root never used again, IAM Identity Center admin user + permission set, `aws configure sso --profile shop-admin`, region `ap-south-1`. If the account is on the AWS Free plan, check that EKS is allowed (upgrading keeps any credits) |
| P4.2 | `infra/bootstrap`: state bucket (versioned, SSE-KMS with the AWS-managed key, block-public-access, TLS-only policy); GitHub OIDC provider; IAM roles `plan`, `apply`, `ecr-push` with exact `sub` conditions; ECR repos (products, orders, payments, db-bootstrap, products-migrations, orders-migrations; decision 24) with scan-on-push, tag immutability and a lifecycle policy (keep 20); AWS Budget $15 with alerts. Start with local state, then migrate it into the bucket (`terraform init -migrate-state`) |
| P4.3 | `modules/network`: VPC, public/private/database subnets in 2 AZs, IGW, single NAT, route tables, S3 gateway endpoint, flow logs (optional, short retention) |
| P4.4 | `modules/eks`: cluster (Kubernetes **1.36**, one minor below the newest standard-support version, as a variable so P7.6 can upgrade it; access entries, KMS secrets encryption, public endpoint restricted to Oggy's IP + private endpoint, audit/authenticator logs to a Terraform-made log group with 7-day retention); spot managed node group; add-ons (vpc-cni with network policy enabled, coredns, kube-proxy, eks-pod-identity-agent); Pod Identity roles and associations (external-secrets, aws-load-balancer-controller, kyverno, orders, products, migrations, db-bootstrap) |
| P4.5 | `modules/data`: RDS PostgreSQL (§5.8 settings), parameter group (`rds.force_ssl=1`), security group allowing 5432 from the node/cluster security group only; Secrets Manager entries (redis, grafana, origin-verify) with KMS; IAM `rds-db:connect` policies per DB user |
| P4.6 | `modules/alb`: internal ALB, security group, HTTP listener + path rules, target groups (ip, `/readyz`) |
| P4.7 | `envs/staging`: wires the modules; backend config; `terraform.tfvars.example`; outputs for the handoff |
| P4.8 | `infra.yml` workflow: `workflow_dispatch` with input `apply|destroy`, environment `staging` (approval), apply role; after apply, writes `envs/staging/` (the `shop-settings` ConfigMap and the TargetGroupBindings) to the GitOps repo with the bot. PR plan job (plan role) posts the plan as a comment |
| P4.9 | `scripts/check-leftovers.sh` and `scripts/aws-down.sh` |
| P4.10 | GitHub App `devsecops-shop-gitops-bot` (Contents: read & write on the GitOps repo only). App ID as a variable, private key as the **only** Actions secret |

**Done when**
- `plan` is clean, and Checkov passes (with documented skips only).
- **Session A:** apply succeeds; `kubectl get nodes` shows 3 spot nodes; a debug pod reaches RDS over TLS; destroy leaves `check-leftovers.sh` reporting **zero**.

**Teach:**
- Terraform state, locking, plan/apply, modules, drift.
- The OIDC trust policy and the `sub` claim.
- VPC tiers and routes; NAT.
- Security groups referencing security groups.
- EKS access entries; Pod Identity.
- Why spot instances.

**Gotchas**
- A job that uses `environment:` changes its OIDC `sub` to `environment:<name>`, so the trust policy must match that.
- Pre-create every log group in Terraform. Otherwise AWS creates them on the fly and they survive `destroy`.
- **Extended-support** EKS versions cost 6× more.
- Pods per node are limited by ENIs/IPs (about 35 on `*.large` without prefix delegation).
- Deleting the state bucket by accident orphans everything. It has `prevent_destroy`.
- KMS keys have a 7-day minimum deletion window.

---

## Phase 5: Delivery to AWS (supply chain + GitOps on EKS)

**Goal:** merges produce signed images in ECR. Argo CD on EKS deploys them with ESO, Pod Identity, IAM DB auth, migrations and enforced Kyverno.

| ID | Task |
|---|---|
| P5.1 | `main.yml`: per changed image (services + db-bootstrap + migrations, decision 24): build → trivy gate → push to ECR (ecr-push role) → Syft SBOM → `cosign sign` (keyless) + `cosign attest` (SBOM) → `actions/attest-build-provenance` → bot commits `sha-xxxxxxx` into the image line of `apps/<svc>/deployment.yaml` (one place, used by kind and staging) |
| P5.2 | Platform apps for staging: AWS Load Balancer Controller (TargetGroupBinding only), External Secrets (ClusterSecretStore with Pod Identity), Kyverno in **Enforce** with ECR credentials through Pod Identity |
| P5.3 | Services on AWS: `DB_AUTH_MODE=iam`, token refresh on new connections, TLS to RDS (with the RDS CA bundle); ExternalSecrets for redis/grafana |
| P5.4 | db-bootstrap Job (master secret via ESO) + Flyway migration Jobs (an init container generates the IAM token as `<svc>_owner`) as PreSync hooks |
| P5.5 | TargetGroupBindings for products and orders in `envs/staging/`, with the ARNs the infra workflow wrote |
| P5.6 | `scripts/bootstrap-argocd.sh staging`: kubeconfig through SSO, install Argo CD, apply the root app |

**Done when**
- **D7:** merge → new pods on EKS, with no human `kubectl`.
- **D8:** an unsigned or Docker Hub image in `shop` → **denied**.
- **D9:** `git revert` rolls back, and self-heal works.
- **D11:** from inside the orders pod, `DROP TABLE` fails and no long-lived credentials exist.
- Targets in the ALB target groups are **healthy**.

**Teach:**
- SBOM, signing and provenance: what each proves.
- Keyless signing (Fulcio and Rekor, in plain terms).
- Admission enforcement.
- ESO flow and refresh.
- IAM DB auth tokens.
- PreSync ordering.
- Why CI never touches the cluster.

**Gotchas**
- ECR tag immutability: cosign signature and attestation tags are unique per digest, which is fine.
- Kyverno must be able to reach ECR and Rekor (egress via NAT).
- NetworkPolicy must allow DNS (kube-dns, UDP/TCP 53) or everything fails mysteriously.
- The Pod Identity agent sits on a link-local address. Allow it in egress policies if it's blocked.
- RDS IAM tokens last 15 minutes, so the connection pool must generate a fresh token for each **new** connection.
- Argo CD can't decrypt or see secrets. Only ESO does.

---

## Phase 6: The front door (Cognito, authorizer, API Gateway, WAF, CloudFront, S3)

**Goal:** the public entry path is fully configured and proven by an automated smoke test.

| ID | Task |
|---|---|
| P6.1 | `modules/identity`: user pool, groups, resource server + scopes, `frontend` (public, PKCE) and `partner` (client credentials) clients, managed login domain prefix; `scripts/seed-users.sh` (oggy-customer, oggy-admin; passwords into Secrets Manager) |
| P6.2 | `services/authorizer`: Lambda built with esbuild; `aws-jwt-verify` verifies the token and requires group `admin`; policy covers all admin methods; returns context (sub, groups). Terraform: function, role, pre-created log group, permission for API Gateway to invoke it |
| P6.3 | `modules/gateway`: REST API with explicit resources and methods per the contract; Cognito and Lambda authorizers; models + request validators; VPC link v2 → ALB; integration header overrides (`X-Request-Id`, dummy `X-Origin-Verify`); stage `staging` with throttling, JSON access logs and gateway responses; usage plans + API keys (`api_key_required` on the partner route); deployment triggered by a hash of the configuration |
| P6.4 | `modules/waf`: regional web ACL (rules §5.3), associated with the stage; logging with redacted header |
| P6.5 | `modules/edge`: S3 bucket (private, OAC policy), CloudFront distribution (two origins, behaviors, policies, CloudFront Function, response headers, `PriceClass_200`, origin path `/staging`) |
| P6.6 | Frontend deploy job: build → `s3 sync` assets (immutable) → upload `index.html` (no-cache) **last** → invalidate `/index.html`. Runs after infra apply and on frontend changes when staging is UP |
| P6.7 | `scripts/smoke-test.sh`: the full request matrix (public 200; no token 401; customer order 201; customer admin route 403; admin 201; invalid body 400; missing idempotency key 400; burst → 429; partner key+token 200; key only 401; direct API URL 403; SQLi probe 403; deep link serves index.html; unknown route 403 "Missing Authentication Token") |

**Done when**
- **D1–D5** pass, and the smoke test is all green.
- CloudFront and API Gateway access logs show the same request ID.

**Teach:**
- Everything in LEARNING_NOTES §2–3 (CDN, OAC, origin cloaking, routing, gateway building blocks, authorizers, throttling, usage plans, validation, deployments).
- Why same-origin needs no CORS.
- 401 vs 403 vs 429.

**Gotchas**
- **Gateway changes need a new deployment.** Terraform triggers it from a hash.
- An unknown route returns 403 "Missing Authentication Token".
- One authorizer per method.
- A cached Lambda authorizer policy is reused across methods.
- Cognito-authorizer scopes need an **access** token, not an ID token.
- CloudFront changes take minutes to propagate.
- The default CloudFront certificate's TLS policy can't be raised: documented Checkov skip.
- WAF log group names must start with `aws-waf-logs-`.
- Don't forward the viewer `Host` header to API Gateway (use `AllViewerExceptHostHeader`).

---

## Phase 7: Observability on EKS, DAST, and the full demo

| ID | Task |
|---|---|
| P7.1 | Monitoring stack synced on staging. Grafana via port-forward. Data-source links working. Two alerts |
| P7.2 | Gateway access-log ↔ Grafana correlation: a runbook query that takes a request ID from the UI → CloudWatch Logs Insights (gateway) → Loki → Tempo |
| P7.3 | `dast.yml` (`workflow_dispatch`): ZAP baseline against the CloudFront URL + ZAP API scan with `api/openapi.yaml`; reports uploaded; fail on High |
| P7.4 | `docs/runbooks/`: aws-session.md, incident-trace-a-request.md, rotate-origin-secret.md (3 steps), rollback.md, teardown-checklist.md |
| P7.5 | Run demos **D1–D12** and record the results (screenshots or notes) in PROGRESS.md |
| P7.6 | **Cluster upgrade 1.36 → 1.37 with the app live (D13).** Before: deprecated/removed API check (EKS upgrade insights + a scanner such as Pluto/kubent on the cluster and the rendered charts), add-on and platform chart compatibility (Argo CD, Kyverno, ALB controller, external-secrets, monitoring) with 1.37, PDBs present, 2 replicas everywhere. Start a request loop against the shop. Then via Terraform (PR → plan → apply, Oggy approves): control plane → managed node group (rolling: each node cordoned and drained, PDBs respected) → add-ons (`vpc-cni`, `coredns`, `kube-proxy`, `eks-pod-identity-agent`) to their 1.37 versions. After: 0 failed requests in the loop, Argo CD Synced/Healthy, Kyverno still enforcing. Record timings and results in PROGRESS.md |

**Done when:** all demos pass, and the environment is destroyed with **zero leftovers** (D12).

**Teach:** golden signals; trace context propagation; DAST vs SAST; how to run an incident from one request ID; Kubernetes upgrades (version skew, deprecated APIs, control plane → nodes → add-ons, PDBs and drains, why there's no downgrade).

**Gotchas**
- ZAP's active scan can trigger WAF blocks. That's expected; review the results with that in mind.
- Keep the ZAP scan scoped to our URL only.
- Upgrade one minor version at a time; it can't be undone. A PDB with `minAvailable` equal to the replica count blocks node drains forever: check PDBs first.

---

## Phase 8: Polish (portfolio)

| ID | Task |
|---|---|
| P8.1 | `README.md`: overview, architecture diagram, demo GIFs/screenshots, "how to run locally", "how to run on AWS (cost!)" |
| P8.2 | "Design decisions" summary linking PROJECT_GOAL §13; "next steps" list (PROJECT_GOAL §11) |
| P8.3 | Final cleanup: delete or keep the persistent bootstrap stack (ECR, state) as Oggy decides; confirm the budget shows the final spend |

---

## AWS session runbook

**Session A (Phases 4–5, about 3–4 hours, ≈ $2–3)**
1. Before starting: Phases 4–5 code merged; `plan` reviewed; PROGRESS.md says staging is **DOWN**.
2. `aws sso login --profile shop-admin` → run the `infra.yml` **apply** (approve it in GitHub) → confirm `envs/staging/` (settings + TargetGroupBindings) was committed to the GitOps repo.
3. `scripts/bootstrap-argocd.sh staging` → watch Argo CD sync → check D7, D8, D9, D11.
4. Set PROGRESS.md to staging **UP** (with the start time).
5. **Before ending:** run the `infra.yml` **destroy** → `scripts/check-leftovers.sh` = zero → set PROGRESS.md to **DOWN**.

**Session B (Phases 6–7, up to one day, ≈ $8–10):** the same start, plus the frontend deploy, `seed-users.sh`, `smoke-test.sh`, the ZAP run, the demos D1–D12, then the cluster upgrade (P7.6, D13). **Always end with destroy + leftover check.**

**If something is stuck during destroy:** look for ENIs left by the VPC link or Lambda, and for security groups still referenced by them. Wait a few minutes and retry. **Never** delete Terraform-managed resources by hand without running `terraform state rm` and noting it in PROGRESS.md.
