# DevSecOps Shop: Project Goal & Design

> **Status:** Agreed design v1, 2026-11-29.
> **Owner:** Oggy (learning DevOps/DevSecOps). Oggy writes the Dockerfiles, CI/CD pipelines, Terraform and Kubernetes files from Claude's explained reference versions, and operates everything. Claude writes the application code and handles the repo/git work, docs and scripts.
> **Change rule:** any change to a decision here needs Oggy's OK and an entry in the decision log ([§13](#13-decision-log)) and in [PROGRESS.md](PROGRESS.md).

**Companion docs**
- [BUILD_PLAN.md](BUILD_PLAN.md): phases, tasks, done-checks and gotchas. *How* we build it.
- [PROGRESS.md](PROGRESS.md): where we are right now. Read this first when resuming.
- [LEARNING_NOTES.md](LEARNING_NOTES.md): concepts taught so far, plus misconceptions that were corrected.

---

## Contents
1. [The goal](#1-the-goal)
2. [What "done" looks like](#2-what-done-looks-like)
3. [Principles](#3-principles-the-rules-everything-follows)
4. [Architecture overview](#4-architecture-overview)
5. [Components: what, why, key settings](#5-components)
6. [Environments](#6-environments)
7. [Ownership boundaries](#7-ownership-boundaries-who-owns-what)
8. [Credentials inventory](#8-credentials-inventory)
9. [Threat model summary](#9-threat-model-summary)
10. [Cost plan & guardrails](#10-cost-plan--guardrails)
11. [Out of scope / next steps](#11-out-of-scope--next-steps)
12. [Repository layout](#12-repository-layout)
13. [Decision log](#13-decision-log)

---

## 1. The goal

Build a **production-style e-commerce platform on AWS** where every part of the delivery and security lifecycle is automated and explainable. That covers code → pipeline → infrastructure → deployment → protection at the edge → runtime → observability.

The app exists to give real DevSecOps practices something real to protect. It has users, roles, money-like data, several services, a database and a public front door. The **learning goal** is that Oggy can explain *what each piece does and why it's there*, and can configure, break and fix each piece without writing application code.

**Constraints**
- **Budget:** about **$10–20 in total**. The AWS environment is created, used for about one day at most, then destroyed.
- **Region:** `ap-south-1` (Mumbai).
- **No custom domain:** we use CloudFront's free `*.cloudfront.net` HTTPS URL.

---

## 2. What "done" looks like

The project is complete when Oggy can demonstrate all of these against the live AWS environment:

| # | Demo | Proves |
|---|---|---|
| D1 | Open the CloudFront URL, log in as **oggy-customer**, browse products, place an order, see it in "My Orders" | The full app path works end to end |
| D2 | Call `POST /api/orders` with **no token** → **401**. Call `POST /api/products` as a customer → **403**. As **oggy-admin** → **201** | Authentication vs authorization at the gateway |
| D3 | Fire 50 requests in a second → some return **429**. A partner client on the free plan hits its daily quota → **429** | Rate limiting and usage plans |
| D4 | Send `{"items":[{"productId":"kb-01","quantity":-5}]}` → **400** from the gateway (it never reaches the service) | Request validation |
| D5 | Call the API Gateway URL directly (bypassing CloudFront) → **403** from WAF. Send `?q=1' OR '1'='1` → **403** | Origin cloaking and WAF rules |
| D6 | Open a PR with a planted secret, a vulnerable dependency, an insecure Terraform resource and a dangerous migration → the PR fails, with findings in the GitHub Security tab | Shift-left DevSecOps pipeline |
| D7 | Merge a change → CI builds, scans, signs and pushes the image → commits the tag to GitOps → Argo CD deploys it. No human runs `kubectl` | CI/CD with GitOps (pull model) |
| D8 | Push an **unsigned** image or an image from Docker Hub into the `shop` namespace → **admission denied** | Supply-chain enforcement (Kyverno) |
| D9 | Break a release, then `git revert` the GitOps commit → the old version is back. `kubectl edit` replicas → Argo CD reverts it | Rollback and self-heal |
| D10 | Make payments slow → an order fails. Take the **request ID** shown in the UI and find the gateway log, the full trace (gateway → orders → payments) and every service's logs in Grafana | Per-request observability |
| D11 | From a shell inside the orders pod: `DROP TABLE orders` → permission denied, and there are no long-lived credentials to find | Least privilege and blast radius |
| D12 | `terraform destroy` → the leftover-check script reports **zero** billable resources | Cost discipline and clean ownership |
| D13 | With the shop running on EKS **1.36** and a request loop hitting it, upgrade the cluster to **1.37** (control plane → nodes → add-ons, through Terraform) → the loop shows **no failed requests** and Argo CD stays Synced/Healthy | Cluster lifecycle: a zero-downtime Kubernetes upgrade |

---

## 3. Principles (the rules everything follows)

| Principle | What it means here | Why |
|---|---|---|
| **Everything as code** | Infrastructure (Terraform), cluster state (Git + Argo CD), pipelines (YAML), policies (Kyverno), DB schema (SQL migrations) | Repeatable, reviewable, scannable, and can be destroyed and rebuilt in minutes |
| **No click-ops** | Nothing Terraform or Argo CD manages is changed by hand | Manual changes cause drift and surprises. Argo CD reverts them, and Terraform's plan shows them |
| **Shift left** | Security checks run on the laptop (pre-commit) and in PRs, not after release | A bug found at commit time costs seconds. In production it costs an incident |
| **Defense in depth** | WAF → gateway auth → service JWT check → NetworkPolicy → DB permissions | No single layer has to be perfect |
| **Least privilege** | Each service, pod, pipeline job and DB user gets only what it needs | Limits the blast radius when (not if) something is compromised |
| **No long-lived credentials** | SSO for humans, OIDC for CI, Pod Identity for pods, 15-minute IAM tokens for the database | Nothing permanent exists that could be stolen |
| **Pull-based delivery (GitOps)** | Argo CD inside the cluster pulls from Git. CI never touches the cluster | CI is a big attack surface, so it holds no cluster credentials |
| **Clear ownership** | Terraform owns AWS. Argo CD owns Kubernetes ([§7](#7-ownership-boundaries-who-owns-what)) | Easier to debug, and `destroy` is always clean |
| **Fail on what's fixable** | Security gates block issues that can be acted on now. Everything else is reported and tracked | A pipeline that's always red gets ignored or disabled |
| **Cost-aware by design** | Ephemeral AWS environment, spot nodes, one NAT gateway, small instances, budget alerts | Stay within $10–20 |

---

## 4. Architecture overview

```
                          Oggy's browser
                                │ HTTPS  https://dXXXX.cloudfront.net
                                ▼
┌────────────────────────── AWS global edge ─────────────────────────────────┐
│ CloudFront distribution                                                      │
│   default (/*)  → S3 frontend bucket (private, OAC)  [cached]                │
│                   + CloudFront Function: SPA deep-link rewrite               │
│                   + security response headers (HSTS, CSP, ...)               │
│   /api/*        → API Gateway origin (HTTPS only)    [never cached]          │
│                   + adds secret header X-Origin-Verify                       │
└──────────────────────────────────────────────────────────────────────────────┘
                                │
┌──────────────────────────── ap-south-1 ─────────────────────────────────────┐
│ AWS WAF (regional web ACL on the API stage)                                   │
│   1. block if X-Origin-Verify missing/wrong   2. AWS managed rule groups      │
│   3. per-IP rate rule                         (logs redact the secret)       │
│ API Gateway REST API, stage "staging"                                        │
│   Cognito authorizer (JWT + scopes) │ Lambda authorizer (admin group)        │
│   throttling · usage plans + API keys · request validation · access logs     │
│   integration: HTTP proxy ──► VPC link v2                                     │
│                                     │                                         │
│ ┌──────────────────── VPC 10.0.0.0/16 (2 AZs) ───────────────────────────────┐│
│ │ public subnets:  NAT gateway (single)                                       ││
│ │ private subnets:                                                            ││
│ │   internal ALB (Terraform-owned) ── target groups ◄─ TargetGroupBinding     ││
│ │   EKS managed node group (spot)                                             ││
│ │     ns shop:  products (Node) ─► redis                                      ││
│ │               orders (Python) ─► payments (Go, internal only)               ││
│ │               migration Jobs (Flyway), db-bootstrap Job                     ││
│ │     ns argocd · external-secrets · kyverno · monitoring · kube-system       ││
│ │ database subnets (no internet route):                                       ││
│ │   RDS PostgreSQL (encrypted, TLS forced, IAM auth) → DBs: products, orders  ││
│ └─────────────────────────────────────────────────────────────────────────────┘│
│ Cognito user pool · Secrets Manager · KMS · ECR · CloudWatch Logs              │
└──────────────────────────────────────────────────────────────────────────────┘

Delivery:  GitHub (devsecops-shop) ──CI──► ECR (signed images)
                        └──commit tag──► GitHub (devsecops-shop-gitops) ◄──pull── Argo CD
```

### One request's journey (Oggy places an order)
1. The browser sends `POST /api/orders` with Oggy's JWT to CloudFront.
2. CloudFront matches `/api/*`, builds a new request to API Gateway and adds `X-Origin-Verify`.
3. WAF checks the secret header, then attack signatures, then the per-IP rate.
4. API Gateway checks, in order:
   - the route exists;
   - the **Cognito authorizer** finds the JWT valid and with scope `shop/orders.write`;
   - **throttling** has capacity;
   - the **body matches** the JSON schema;
   - then it writes the access log, adds `X-Request-Id`, and overwrites the secret header with a dummy value.
5. VPC link → internal ALB → orders target group → an orders pod.
6. The orders service:
   - **verifies the JWT again** (defense in depth);
   - calls products for prices, then payments to charge;
   - writes to Postgres as `orders_app`, using a 15-minute IAM token.
7. Every hop emits a trace span and JSON logs tagged with `trace_id` and `request_id`. The response carries `X-Request-Id` back to the UI.

---

## 5. Components

### 5.1 Application

| Part | Tech | What it does | Why this design |
|---|---|---|---|
| **frontend** | React + Vite + TypeScript, OIDC client (Authorization Code + PKCE) | Catalog, cart, checkout, My Orders, admin "add product". Shows the request ID on errors | An SPA builds to static files, which fits S3 + CDN. PKCE because a browser can't keep a client secret |
| **products** | Node.js (LTS), Postgres, Redis cache | Product catalog. Public reads, admin writes. Partner catalog endpoint | Shows caching (Redis), public vs admin routes, and usage plans |
| **orders** | Python FastAPI, Postgres | Create and list orders for the logged-in user. Idempotency key on create | The core business flow. Shows service-to-service calls, migrations and IAM DB auth |
| **payments** | Go (stdlib), stateless | Mock charge: approves or declines. Configurable latency and failure rate | Internal-only (never exposed through the gateway). Used to demo NetworkPolicy and tracing a slow dependency |
| **authorizer** | Node.js Lambda (`aws-jwt-verify`) | Verifies the Cognito JWT and requires group `admin` | Group-based authorization, which Cognito scopes can't express per user |
| **redis** | Official Redis image, in-cluster, password-protected, no persistence | Cache for the product list (60-second TTL, cleared on writes) | Cheaper than ElastiCache for a one-day environment. Shows a second protected dependency |
| **postgres** | RDS PostgreSQL (AWS) / official postgres image (local) | Two databases: `products`, `orders` | Managed, encrypted and backed up on AWS. Same engine locally |

**Polyglot on purpose:** three languages means three dependency ecosystems (npm, pip, Go modules) and three build styles, so the pipeline and scanners must handle all of them, just like a real company's.

**API contract** (routes exposed through API Gateway; everything else is internal):

| Method & path | Who | Gateway auth | Limits & validation |
|---|---|---|---|
| `GET /api/products` | anyone | none | stage default throttle |
| `GET /api/products/{id}` | anyone | none | stage default throttle |
| `POST /api/products` | admin | **Lambda authorizer** (group `admin`) | JSON schema |
| `GET /api/orders` | logged-in user (own orders only) | **Cognito**, scope `shop/orders.read` | stage default throttle |
| `GET /api/orders/{id}` | owner of the order | **Cognito**, scope `shop/orders.read` | stage default throttle |
| `POST /api/orders` | logged-in user | **Cognito**, scope `shop/orders.write` | 20 rps / burst 40; JSON schema; `Idempotency-Key` header required |
| `GET /api/partner/catalog` | partner systems | **Cognito**, scope `shop/partner.read` (client-credentials token) **+ API key** | Usage plan: free 5 rps / 1,000 per day; pro 50 rps / 100,000 per day |

Internal only (never routed by the gateway): `POST /internal/charge` (payments), `/healthz` and `/readyz` (all services), `/metrics`.

> **Important AWS rule:** a REST API method has **exactly one authorizer**. So admin routes use the Lambda authorizer *alone*. It fully verifies the JWT (signature, issuer, expiry, `token_use`) **and** checks the group. User routes use the Cognito authorizer with scopes.

### 5.2 Edge: CloudFront + S3
- **What:** a global CDN in front of everything. It serves the frontend from a **private** S3 bucket and forwards `/api/*` to API Gateway.
- **Why:**
  - Speed, and less load on the origins.
  - Free HTTPS.
  - Shield Standard DDoS absorption.
  - **One front door** for all traffic.
- **Key settings:**
  - **S3 origin with OAC:** the bucket allows only this distribution. Block-public-access is on. We do **not** use S3 static website hosting, because it requires a public bucket and HTTP.
  - **Behaviors:**
    - Default → S3, using the managed `CachingOptimized` cache policy.
    - `/api/*` → API Gateway, using `CachingDisabled` and the `AllViewerExceptHostHeader` origin request policy. All HTTP methods are allowed.
  - **Origin custom header:** `X-Origin-Verify: <random secret>` on the API origin. Origin protocol is HTTPS only, TLS 1.2+. Origin path is `/staging`.
  - **CloudFront Function** on the default behavior: paths with no file extension are rewritten to `/index.html`, so SPA deep links like `/orders/991` work. We **don't** use distribution-wide custom error pages, because those would also rewrite API errors.
  - **Response headers policy:** HSTS, `X-Content-Type-Options`, `X-Frame-Options`, `Referrer-Policy` and a Content-Security-Policy.
  - **Cache rules for frontend files:**
    - Hashed `/assets/*`: `max-age=31536000, immutable`.
    - `index.html`: `no-cache`.
    - CI uploads assets first and `index.html` last.
  - **Price class:** `PriceClass_200` (includes India edges, cheaper than "All").
- **Same-origin, so no CORS:** the frontend and the API share one CloudFront hostname, so the browser treats them as the same origin. We deliberately send **no** CORS headers, which means other websites' JavaScript can't read our API's responses.
- **Known limitation:** with the default `*.cloudfront.net` certificate, CloudFront's minimum viewer TLS version can't be raised. A custom domain with an ACM certificate fixes this. The related Checkov finding gets a **documented skip**.

### 5.3 AWS WAF
- **What:** a regional web ACL attached to the API Gateway stage. It inspects every request before the gateway processes it.
- **Why:** the gateway checks *who you are*; WAF checks *whether this looks like an attack*. WAF also enforces "only via our CloudFront".
- **Rules, in order:**
  1. **Origin verify:** block unless `X-Origin-Verify` equals the secret. During rotation it accepts old **or** new.
  2. `AWSManagedRulesCommonRuleSet` (OWASP-style attacks).
  3. `AWSManagedRulesKnownBadInputsRuleSet` (e.g. Log4Shell patterns).
  4. `AWSManagedRulesSQLiRuleSet`.
  5. `AWSManagedRulesAmazonIpReputationList`.
  6. **Rate-based:** 300 requests per IP per 5 minutes → block.
- **Logging:** to a CloudWatch log group named `aws-waf-logs-shop-staging`, with the **`x-origin-verify` header redacted**.
- **Why not WAF on CloudFront?** A CloudFront-scoped WAF must live in `us-east-1`. A regional WAF on the API stage protects the API in our own region and also covers anyone bypassing CloudFront. The frontend is static files, which CloudFront and Shield already protect.

### 5.4 API Gateway (REST API)
- **What:** the single front door for the API. It handles routing, authentication, authorization, throttling, quotas, validation, logging and stages.
- **Why REST and not HTTP API:** REST has usage plans and API keys, request validation, caching, direct WAF support and canary stages. More features means more to learn, which was Oggy's explicit goal. The HTTP API flavor is cheaper and simpler but lacks most of these.
- **Key settings:**
  - Regional endpoint, stage `staging`, **explicit Terraform resources** for every resource and method, so each concept is visible. No `{proxy+}` catch-all.
  - Integration: `HTTP_PROXY` through **VPC link v2** to the **internal ALB**.
  - Integration request parameter overrides:
    - `X-Request-Id` ← `$context.requestId`
    - `X-Origin-Verify` ← a static dummy value, so the secret never reaches the services.
  - **Throttling:**
    - Stage default 50 rps / burst 100.
    - `POST /api/orders` at 20 / 40.
    - Usage plans `partner-free` and `partner-pro` with API keys.
  - **Request validation:** a JSON-schema model for `POST /api/orders` and `POST /api/products`, plus required-header validation.
  - **Gateway responses:** JSON bodies for 400/401/403/429/5xx that include the request ID.
  - **Access logs:** JSON to CloudWatch. Fields: requestId, extendedRequestId, ip, user (`$context.authorizer.claims.sub` / principalId), method, path, status, latency, authorizer error, WAF response.
  - Integration timeout: the 29-second default.
  - Response caching: off by default; optional exercise (about $0.02/hour).
  - Canary: an optional exercise.
- **Remember:** changes are only live after a **deployment** to the stage. In a REST API, an unknown route returns **403 "Missing Authentication Token"**, not 404.

### 5.5 Identity: Cognito + authorizers
- **What:** the Cognito user pool is our **OIDC provider**. It stores users (not us), runs the login page and issues JWTs.
- **Why:**
  - We never handle passwords.
  - Users get MFA and the managed login page for free.
  - Standards-based OIDC.
  - The free tier covers us.
- **Key settings:**
  - Pool: `shop-staging-users`.
  - Groups: `customer`, `admin`.
  - Resource server `shop` with scopes `orders.read`, `orders.write`, `products.write`, `partner.read`.
  - App clients:
    - `frontend`: **public**, no secret. Authorization code + PKCE. Scopes `openid email shop/orders.read shop/orders.write`. Callback = the CloudFront URL.
    - `partner`: **confidential**, client-credentials grant. Scope `shop/partner.read`. The secret is stored in Secrets Manager.
  - Test users are created by a script: `oggy-customer` and `oggy-admin`.
  - **Lambda authorizer:** `TOKEN` type, result cache TTL 300 seconds. The returned policy must cover **all** admin methods, because the cached policy is reused across methods.
    - Trade-off: removing a user from `admin` takes up to 5 minutes to take effect.
- **Tokens:** access tokens last 1 hour. Services verify tokens themselves too, using Cognito's public JWKS.

### 5.6 Network
- **What:** VPC `10.0.0.0/16` across **2 AZs**, with three tiers of subnets:

  | Tier | Contains | Internet route |
  |---|---|---|
  | public | NAT gateway only | yes (internet gateway) |
  | private | EKS nodes and pods, internal ALB, VPC link ENIs | outbound only, via NAT |
  | database | RDS | **none** |

- **Why:**
  - Nothing that runs our code has a public IP.
  - The database tier has no internet route at all.
  - EKS and RDS both require at least 2 AZs.
- **Key settings:**
  - **Single NAT gateway** (a cost trade-off; production uses one per AZ).
  - **S3 gateway endpoint** (free), which cuts NAT data costs for ECR image layers.
  - **Internal ALB, created by Terraform:**
    - Listener rules: `/api/products*` and `/api/partner/*` → products; `/api/orders*` → orders; default → fixed 404.
    - Target groups use `target_type = ip`, with health check `/readyz`.
    - The ALB's security group allows only the VPC link's security group.
  - HTTP between the VPC link and the ALB stays inside the VPC. **Accepted risk**, documented; production would use HTTPS with a private certificate.

### 5.7 EKS (Kubernetes)
- **What:** a managed Kubernetes control plane plus a **managed node group on spot instances**.
- **Why:**
  - The industry-standard runtime.
  - It enables GitOps, NetworkPolicy, admission control and Pod Identity, which are the main things to learn here.
  - Spot is about 70% cheaper. Two replicas per service survive a spot reclaim.
- **Key settings:**
  - Kubernetes version: starts at **1.36**, one minor version below the newest, so the app is deployed first and the cluster is then **upgraded to 1.37 while it runs** (D13, Oggy's request 2026-12-02). Both are in **standard** support (1.36 until 2027-08-02, 1.37 until 2027-12-01). **Never extended support**, which costs 6× more. EKS upgrades one minor version at a time and can't go back.
  - Node group: spot, instance types `t3.large`, `t3a.large`, `m5.large`, `m5a.large`, `m6i.large` (diversity improves spot availability). Min 2, desired 3, max 4.
  - Add-ons: `vpc-cni` with **NetworkPolicy enforcement enabled** (otherwise policies are silently ignored), `coredns`, `kube-proxy`, `eks-pod-identity-agent`.
  - **No EBS CSI and no PVCs.** Observability data and Redis use ephemeral storage, so `destroy` leaves no orphaned volumes.
  - Auth mode: access entries (API). Only Oggy's SSO admin role is a cluster admin. **CI has no access entry.**
  - API endpoint: public, but **restricted to Oggy's IP**, plus a private endpoint.
  - Secrets envelope-encrypted with a KMS key.
  - Control-plane `audit` and `authenticator` logs to a Terraform-managed log group with 7-day retention.
- **Alternatives rejected:**
  - EKS Auto Mode: adds a per-instance fee and hides the parts we want to learn.
  - Karpenter: more moving parts than a one-day environment needs.
  - ECS: less Kubernetes learning.

### 5.8 Data: RDS, database design, migrations
- **Server:** RDS PostgreSQL (latest major), `db.t4g.micro`, 20 GB gp3, **single-AZ**.
  - Storage encrypted with KMS. `rds.force_ssl = 1`.
  - **IAM database authentication on.**
  - **AWS-managed master password** (`manage_master_user_password`): AWS generates it, stores it in Secrets Manager and rotates it. Terraform never sees it.
  - Backups kept for 1 day. `deletion_protection = false` and `skip_final_snapshot = true`. **Staging only: never do this in production.**
- **Logical design:** one server, **database per service** (`products`, `orders`).
  - Cross-database queries are impossible.
  - Services talk only through APIs.
  - Moving a database to its own server later only changes Terraform and config, not code.
- **Three DB users per service:**
  - `master`: used only by the **db-bootstrap Job**, which creates the databases and roles and does nothing if they already exist.
  - `<svc>_owner`: owns the schema. Used only by that service's **migration Job** (Flyway), via an IAM token.
  - `<svc>_app`: `SELECT, INSERT, UPDATE` only (no DDL, i.e. no `CREATE`/`ALTER`/`DROP`). Used by the running app, via an IAM token.
- **Migrations:** plain SQL files (`V1__*.sql`) run by Flyway in a Kubernetes Job, as an **Argo CD PreSync hook**.
  - The SQL is **baked into images** built from the app repo (decision 24): `shop/products-migrations` and `shop/orders-migrations` (a trimmed Flyway: Temurin JRE + Flyway's PostgreSQL parts only) and `shop/db-bootstrap` (psql + `bootstrap.sql`). Same `sha-` tags, ECR, signing and Kyverno checks as the services, so the schema that runs is exactly the reviewed one.
  - The schema is ready before new pods start.
  - A failed migration stops the deploy and the old pods keep serving.
  - Rules:
    - **Forward-only.**
    - **expand → migrate → contract** for any breaking change.
    - **Squawk** lints every migration in PRs.
- **Why the migrations run in-cluster:** the database is private, so only something inside the VPC can reach it. Running there keeps DB credentials away from CI and keeps the schema version and code version in the **same Git commit**.

### 5.9 Secrets & workload identity
- **What:**
  - **AWS Secrets Manager** is the single home for real secrets.
  - **External Secrets Operator (ESO)** syncs them into Kubernetes Secrets, which are mounted into pods as **files**.
  - **EKS Pod Identity** gives each service account its own IAM role.
- **Why:**
  - Git holds only *pointers* to secrets, never values.
  - Every read is audited in CloudTrail.
  - Rotation is possible without redeploying.
  - Pod Identity needs no per-cluster OIDC setup and no role ARNs in Kubernetes manifests: associations are made in Terraform by namespace and service account name.
- **Naming:** `shop/staging/<name>`. ESO's role can read only `shop/staging/*` plus the RDS-managed secret.
- **Kubernetes Secret hardening:** KMS envelope encryption, and RBAC so only the owning service account and admins can `get` secrets.
- **Alternatives rejected:**
  - Secrets Store CSI Driver: valid, but ESO is simpler to learn.
  - IRSA: older and more setup than Pod Identity.
  - DB passwords for the apps: replaced by IAM authentication.

### 5.10 Infrastructure as Code: Terraform
- **What:** two Terraform root stacks built from reusable modules:
  - `infra/bootstrap` (**persistent**, costs cents per month): state bucket, GitHub OIDC provider, CI IAM roles, ECR repositories, AWS Budget.
  - `infra/envs/staging` (**ephemeral**): network, EKS, data, ALB, identity (Cognito, authorizer), gateway, WAF, edge (CloudFront, S3).
- **Why:**
  - One command builds or destroys the whole environment, which is what keeps us within budget.
  - PRs show `terraform plan`.
  - Scanners catch misconfigurations before they exist.
- **Key settings:**
  - S3 backend with **native S3 locking** (`use_lockfile = true`; no DynamoDB).
  - The state bucket is versioned, encrypted (SSE-KMS with the AWS-managed key, so no $1/month key), private, with block-public-access on.
  - Default tags on every resource: `Project=devsecops-shop`, `Env=staging`, `ManagedBy=terraform`.
  - Module layout and providers are pinned with a lock file.
- **Infra → Kubernetes handoff:** after `apply`, the infra workflow writes the non-secret outputs into `envs/staging/` in the GitOps repo as plain YAML, using the GitOps bot: the `shop-settings` ConfigMap (RDS endpoint, login issuer and client IDs) and the TargetGroupBindings (target group ARNs). Argo CD picks them up from there. Kubernetes never reads Terraform state.

### 5.11 CI: GitHub Actions and the DevSecOps toolchain
- **What:** workflows in the app repo, using **OIDC to AWS** (no stored AWS keys).
- **Why:** to automate building, testing and every security check, with results in one place: the GitHub **Security** tab, via SARIF.
- **AWS roles (IAM trust conditions on the token's `sub` claim):**
  - `plan` (read-only): `repo:<OWNER>/devsecops-shop:pull_request`.
  - `apply`: `repo:<OWNER>/devsecops-shop:environment:staging`. The GitHub environment `staging` **requires Oggy's approval**.
  - `ecr-push`: `repo:<OWNER>/devsecops-shop:ref:refs/heads/main`.

**Pipeline stages and tools.** In this table, "fix available" means a fixed version exists.

| Stage | Tool | Catches | Gate |
|---|---|---|---|
| **Laptop** (pre-commit) | Gitleaks | secrets | block commit |
| | Hadolint | Dockerfile issues (root user, unpinned base) | block commit |
| | terraform fmt / TFLint | formatting, invalid Terraform | block commit |
| | actionlint | broken workflow YAML | block commit |
| **PR** | Gitleaks (full history) | secrets | fail |
| | Semgrep | insecure code patterns (SAST) | fail on High |
| | CodeQL | data-flow vulnerabilities (SAST) | fail on High |
| | Trivy fs | vulnerable dependencies (SCA), secrets, misconfigurations | fail on Critical/High **with fix available** |
| | Dependency Review | risky new dependencies or licenses introduced by the PR | fail |
| | Checkov + Trivy config | insecure Terraform | fail (documented skips only) |
| | Squawk | dangerous SQL migrations | fail |
| | Unit tests (all services) | broken logic | fail |
| | Docker build + Trivy image | OS/library CVEs in the image | fail on Critical with fix available |
| | actionlint + zizmor | insecure workflows (script injection, excessive permissions) | fail |
| | terraform plan | infra diff posted as a PR comment | review only |
| **Main** (merge) | Build → Trivy gate → push to ECR | the same CVE gate, before publishing | fail |
| | Syft | SBOM (CycloneDX), attached as a signed attestation | none (record) |
| | Cosign (keyless) | signature proving "built by our main workflow" | enforced by Kyverno |
| | SLSA provenance (`actions/attest-build-provenance`) | signed record of how and where the image was built | none (record) |
| | GitOps bot | commits the new image tag to the GitOps repo | none |
| **GitOps repo PR** | kubeconform, Kubescape, Kyverno CLI tests | invalid or insecure manifests, policy regressions | fail |
| **Cluster** | Kyverno | unsigned or foreign images, `:latest`, missing limits | admission denied |
| **After deploy** (manual) | OWASP ZAP (baseline + API scan from OpenAPI) | running-app issues: headers, info leaks, injection | fail on High |
| **Repo hygiene** | Dependabot, SHA-pinned actions, minimal `permissions:`. GitHub repo settings stay at defaults (no rulesets or Scorecard; decision 2026-11-29 in PROGRESS.md). GitHub's defaults for new public repos still give secret scanning + push protection | stale dependencies, hijacked actions | n/a |

- **Unfixed CVEs:** reported in the Security tab, assessed and mitigated, and exceptions go in `.trivyignore` **with a reason and an expiry date**.
- **Repos are public:** CodeQL, code scanning and artifact attestations are free for public repos. No secrets are in Git by design.

### 5.12 CD: GitOps with Argo CD and plain manifests
- **What:**
  - **Argo CD** runs in the cluster and continuously makes the cluster match the **GitOps repo**.
  - **Our services are plain Kubernetes YAML**, one folder per service (`apps/<service>/`), written with **staging values** and **identical on kind and on staging**. No chart of our own, no templating (decision 22).
  - **Only what physically differs per place lives in `envs/<place>/`:**
    - a non-secret settings ConfigMap `shop-settings` (database host, DB auth mode, TLS mode, login issuer, keys URL, client IDs), which the services read with `envFrom`;
    - **staging only:** TargetGroupBindings, ExternalSecrets, the Kyverno signature policy in Enforce mode. The infra workflow writes the settings and target group ARNs from Terraform outputs;
    - **local only:** in-cluster Postgres, the mock login server, the local edge. DB passwords are Secrets created by `scripts/local-secrets.sh`.
  - **Images:** the same ECR name everywhere (`<registry>/shop/<service>:sha-xxxxxxx`, `imagePullPolicy: IfNotPresent`). On kind, the image is built on the laptop, tagged with that exact name and copied into the nodes with `kind load`, so nothing is pulled (tested 2026-12-02: "already present on machine"; without the load → `ErrImagePull`).
  - **Third-party tools** (Kyverno, External Secrets, LB controller, monitoring) are deployed by Argo CD from their **official Helm charts**. We write only the Argo CD Application and its settings; Helm runs inside Argo CD. Argo CD itself is installed from its official install manifest.
- **Why:**
  - **Pull model:** CI never holds cluster credentials.
  - Git history is the deploy history.
  - Rollback = `git revert`.
  - Self-heal undoes manual changes.
  - **Plain YAML:** the file in Git is exactly what the cluster receives, with no template layer to learn or debug. Trade-off: the shared parts (securityContext, probes, spread rule) are repeated in each service, so a change must be made in every service. Kyverno policies and kubeconform in CI catch a service that misses one.
- **Key settings:**
  - App-of-apps: a root Application → platform apps → workload apps, ordered with **sync waves**:
    1. ESO, LB controller, Kyverno + policies
    2. secrets, db-bootstrap
    3. apps (with migration PreSync hooks)
  - Staging uses **auto-sync with `selfHeal` and `prune`**.
  - Image tags look like `sha-<7-char git sha>`. **Never `latest`.**
  - **Argo CD itself** is installed by `scripts/bootstrap-argocd.sh`, run from Oggy's laptop once per environment. This keeps CI out of the cluster.
- **What each service folder (`apps/<service>/`) holds:**
  - Deployment: 2 replicas, restricted securityContext, read-only root filesystem, resource requests and limits, liveness/readiness probes, topology spread across nodes, settings from `shop-settings` via `envFrom`.
  - Service, ServiceAccount, PodDisruptionBudget.
  - NetworkPolicy.
  - Migration Job hook (when the service has migrations).
  - ServiceMonitor.
  - ExternalSecrets and TargetGroupBindings are **not** here: they only exist on AWS, so they live in `envs/staging/`.

### 5.13 Supply chain & admission control
- **What:** every image is scanned, given an SBOM, **signed with Cosign (keyless)** and given SLSA provenance. **Kyverno** only admits signed images from our ECR into namespace `shop`.
- **Why:** this proves that what runs in the cluster was built by our pipeline from our repo, and blocks anything else, even if someone gets write access to the GitOps repo or ECR.
- **Key settings:**
  - Keyless signing identity: issuer `https://token.actions.githubusercontent.com`, subject = our `main` workflow.
  - Kyverno also rewrites the image tag to its digest, so a tag can't be swapped after verification.
  - Kyverno needs ECR read access through Pod Identity.
  - The signature policy exists **only on staging** (`envs/staging/`, Enforce), because images loaded into kind are unsigned. The other policies (only our registry, no `latest`, limits required) are the same on both.
  - At build time, use whichever Kyverno image-verification policy type is current.

### 5.14 Kubernetes security
- **Pod Security Admission:** `restricted` on namespace `shop`. That means non-root, no privilege escalation, all Linux capabilities dropped, and the default seccomp profile.
- **NetworkPolicy:** default-deny for ingress and egress in `shop`, then explicit allows:

  | Pod | May receive from | May send to |
  |---|---|---|
  | products | ALB (private subnet CIDRs) | RDS (5432), redis, OTel collector, DNS |
  | orders | ALB | products, payments, RDS, OTel collector, DNS |
  | payments | **orders only** | OTel collector, DNS |
  | redis | **products only** | (nothing) |
  | migration Jobs | (nothing) | RDS, DNS |

- **RBAC:** no wildcard roles for workloads. Service account tokens are only mounted where they're needed.
- **Images:** multi-stage builds. Distroless for Go, slim images for Node and Python. Non-root user. No shell in the final image where possible.

### 5.15 Observability
- **What:** OpenTelemetry in every service. One **OTel Collector** ships traces to **Tempo** and container logs to **Loki**. **Prometheus** scrapes metrics. **Grafana** shows everything, with links between logs and traces.
- **Why:** to find out *why* a single request failed in minutes, using one ID. A vendor-neutral standard means we could swap the backend later without touching code.
- **Key settings:**
  - Every service logs JSON with `trace_id`, `span_id`, `request_id`, `user_id`, `service`.
  - The gateway's `$context.requestId` arrives as `X-Request-Id`. It's recorded as a span attribute and returned to the client.
  - Grafana data-source links: Loki `trace_id` → Tempo, and Tempo → Loki logs.
  - Two alerts: high 5xx rate, and a crash-looping pod.
  - Grafana is reached **only** via `kubectl port-forward`. Its admin password comes from Secrets Manager.
  - Storage is ephemeral (acceptable for a one-day environment).
  - Locally, docker-compose uses the all-in-one `grafana/otel-lgtm` image.
  - The Promtail log shipper is **not** used (end of life). The OTel Collector does the job instead.

---

## 6. Environments

| Env | Where | Purpose | Differences from staging |
|---|---|---|---|
| **local-compose** | docker-compose on Oggy's laptop | Fast app development and the first end-to-end demo | Mock OIDC server (`mock-oauth2-server`) instead of Cognito. A Caddy "local edge" routes requests instead of CloudFront + API Gateway. Password DB auth. All-in-one Grafana. Services still verify JWTs |
| **local-kind** | kind cluster on the laptop, Argo CD, the GitOps repo: the same `apps/` manifests as staging + `envs/local` | Learn Kubernetes, GitOps, NetworkPolicy, Kyverno and observability **for free** | Only `envs/local` differs: the `shop-settings` values (password DB auth, mock login server), in-cluster Postgres (official image), DB passwords created by a script, no image-signature policy. Images built on the laptop and loaded with `kind load` under the staging (ECR) name |
| **staging** | AWS ap-south-1, **ephemeral** | The real thing for the AWS sessions | Full design as described above |

The services support `DB_AUTH_MODE=iam|password` and a configurable OIDC issuer, so the **same images** run in every environment.

---

## 7. Ownership boundaries (who owns what)

| Owner | Owns | Never touches |
|---|---|---|
| **Terraform** (`infra/`) | Every AWS resource: VPC, EKS, node group, RDS, ALB and target groups, Cognito, Lambda, API Gateway, WAF, CloudFront, S3, KMS, Secrets Manager entries, IAM roles, Pod Identity associations, ECR, log groups, budget | Kubernetes objects (the only exception is the one-time Argo CD bootstrap script) |
| **Argo CD** (GitOps repo) | Every Kubernetes object: platform add-ons, policies, workloads, Jobs, ExternalSecrets, TargetGroupBindings | AWS resources |
| **Controllers** (bridges) | AWS LB Controller: registers pod IPs into Terraform's target groups. ESO: copies secret values into the cluster | Creating or deleting AWS infrastructure |
| **CI** (GitHub Actions) | Building, scanning, signing, pushing images. `terraform plan/apply` through approved roles. Committing tags and outputs to the GitOps repo | The cluster (no credentials) |
| **Oggy** | Approvals, the bootstrap scripts, reviewing plans and PRs, demos | Console changes to managed resources |

---

## 8. Credentials inventory

**Identity-based (nothing stored):**

| Who → what | Mechanism |
|---|---|
| Oggy → AWS | IAM Identity Center (SSO) + MFA. `aws sso login` gives temporary credentials |
| Oggy → EKS | SSO role → EKS access entry. kubectl gets short-lived tokens |
| CI → AWS | GitHub OIDC → `plan` / `apply` / `ecr-push` roles, 1-hour credentials |
| Pods → AWS | EKS Pod Identity, one role per service account |
| Apps and migrations → Postgres | RDS IAM auth, 15-minute tokens |
| Nodes → ECR | node IAM role |
| Image signing | Cosign keyless (no key exists) |
| Authorizer and services → JWT verification | Cognito public JWKS (no secret needed) |

**Stored secrets:**

| Secret | Created by | Stored in | Read by | Rotation |
|---|---|---|---|---|
| RDS master password | AWS (managed) | Secrets Manager | db-bootstrap Job only | automatic |
| Redis password | Terraform (random) | Secrets Manager | redis, products | re-apply |
| Origin-verify header | Terraform (random) | Secrets Manager + CloudFront/WAF config | Terraform | 3-step rotation |
| Partner client secret | Cognito | Secrets Manager | partner, smoke tests | regenerate |
| Usage-plan API keys | API Gateway | Secrets Manager (copy for tests) | partner, smoke tests | create new, delete old |
| Grafana admin password | Terraform (random) | Secrets Manager | Grafana | re-apply |
| GitOps bot private key (GitHub App) | Oggy, once | **GitHub Actions secret** (the only one) | CI on `main` | regenerate in GitHub |
| Argo CD initial admin password | Argo CD | Kubernetes Secret | Oggy, once; then deleted | one-time |
| Test user passwords | seed script | Secrets Manager | Oggy | re-run script |

**Public by design (not secrets):** Cognito pool ID and frontend client ID, AWS account ID, role ARNs, API Gateway URL.
**Kept out of public Git anyway (private details):** Oggy's IP and Oggy's email. These live in GitHub Actions variables or a git-ignored `terraform.tfvars`.
**AWS account ID:** appears in the **GitOps repo only**, as part of every ECR image name and ARN (decision 23). The app repo keeps it in the GitHub variable `AWS_ACCOUNT_ID`.

**Never put secrets in:** Git, Docker image layers, CI logs, ConfigMaps, the frontend bundle.

---

## 9. Threat model summary

| Threat | Example | Controls |
|---|---|---|
| Secret leaked in code | AWS key committed | Gitleaks (pre-commit + CI), push protection, no long-lived keys exist to leak |
| Vulnerable dependency | A library with a known CVE | Trivy fs/image, Dependabot, Dependency Review, SBOM for incident response |
| Insecure code | SQL injection in orders | Semgrep, CodeQL, parameterized queries, WAF SQLi rules, `orders_app` has no DDL |
| Insecure infrastructure | Public RDS, open security group | Checkov/Trivy config in PRs, private database subnets, security groups referencing other security groups |
| Bypassing the edge | Calling the API Gateway URL directly | Secret header + WAF, internal ALB, VPC link only |
| Stolen or forged token | A user edits their JWT's group to `admin` | Signature verification at the gateway **and** in the services, 1-hour expiry |
| Broken access control | User A reads user B's order | Services filter by the JWT `sub`. ZAP / tests check ownership |
| Abuse or flooding | Scraping or brute force | WAF rate rule, stage/method throttling, usage plans, Shield Standard |
| Compromised CI | A malicious GitHub Action | No cluster credentials in CI, short-lived OIDC roles, SHA-pinned actions, zizmor, Kyverno signature enforcement |
| Malicious image | An unsigned or foreign image deployed | Kyverno verifyImages + registry restriction |
| Pod compromise | RCE in products | Restricted PSA, read-only filesystem, NetworkPolicy, short-lived scoped credentials, DB least privilege |
| Data exposure at rest / in transit | Stolen disk, sniffed traffic | KMS everywhere, TLS on every external hop, `rds.force_ssl` |
| Cost attack / runaway spend | Forgotten environment, request floods | Budgets alerts, ephemeral environment + leftover check, throttling |

---

## 10. Cost plan & guardrails

**Approximate cost of a 24-hour staging run** (ap-south-1; verify current prices):

| Item | Approx. per 24h |
|---|---|
| EKS control plane ($0.10/hour) | $2.40 |
| 3 × spot `*.large` nodes | ~$2.00–2.50 |
| NAT gateway (hourly + small data) + its public IPv4 | ~$1.50 |
| Internal ALB | ~$0.70 |
| RDS `db.t4g.micro` + 20 GB | ~$0.60 |
| WAF (web ACL + rules, prorated) | ~$0.35 |
| CloudWatch Logs, Secrets Manager, KMS, Lambda, API Gateway, CloudFront, S3 | ~$0.50 |
| **Total** | **≈ $8–10** |

**Persistent (between sessions):** state bucket and ECR storage, a few cents per month. The AWS Budget itself is free.

**Recommended AWS usage:**
- **Session A:** Phases 4–5, about 3–4 hours, ≈ $2–3.
- **Session B:** Phases 6–7, up to one day, ≈ $8–10, including the 1.36 → 1.37 upgrade (about 1 hour, ≈ $0.50).
- **Total ≈ $12–14.** Everything else (plans, scans, local work) costs $0.

**Guardrails:**
1. AWS Budget of $15/month, with emails at 50%, 80% and 100% (actual) and 100% (forecast).
2. `scripts/aws-down.sh` destroys the staging stack, and `scripts/check-leftovers.sh` lists anything billable that's still there: EKS, EC2, NAT, ELB, RDS, EBS volumes, Elastic IPs, log groups, KMS keys.
3. PROGRESS.md always records whether staging is **UP** or **DOWN**.
4. EKS stays on a standard-support version.
5. No PVCs. Log groups are created by Terraform with retention, so nothing is orphaned.

---

## 11. Out of scope / next steps

Deliberately left out to keep the project simple and cheap. These are documented as "how I'd extend it":
- Custom domain (Route 53, ACM, external-dns), and a CloudFront WAF in us-east-1.
- Production environment: Multi-AZ RDS, NAT per AZ, a separate AWS account per environment (AWS Organizations).
- Runtime threat detection: Falco, GuardDuty EKS Runtime Monitoring.
- Service mesh with mTLS between services (Istio / Linkerd).
- Autoscaling: HPA, Karpenter. Progressive delivery: Argo Rollouts canaries.
- Durable observability storage (S3-backed Loki/Tempo), and alert routing to Slack/email.
- Secrets rotation automation for the origin-verify secret (Secrets Manager rotation Lambda).

---

## 12. Repository layout

Two repos, deliberately: **CI watches the app repo; Argo CD watches the GitOps repo.** Separating them gives each a different job and different permissions.

```
/home/oggy/project/                     ← local workspace (not a git repo)
├── CLAUDE.md                           ← imports the docs below for every new chat
├── devsecops-shop/                     ← REPO 1 (public): code, infra, CI, docs
│   ├── CLAUDE.md
│   ├── .github/workflows/              pr.yml, codeql.yml, main.yml, infra.yml, dast.yml, scorecard.yml
│   ├── .github/dependabot.yml
│   ├── .pre-commit-config.yaml  .gitleaks.toml  .trivyignore  .gitignore
│   ├── docs/                           PROJECT_GOAL.md, BUILD_PLAN.md, PROGRESS.md, LEARNING_NOTES.md, runbooks/
│   ├── api/openapi.yaml                API contract (used by tests and ZAP)
│   ├── frontend/
│   ├── services/{products,orders,payments,authorizer}/   (+ migrations/ for products and orders)
│   ├── db/bootstrap/bootstrap.sql
│   ├── infra/bootstrap/                persistent stack
│   ├── infra/modules/{network,eks,data,alb,identity,gateway,waf,edge}/
│   ├── infra/envs/staging/             ephemeral stack
│   ├── local/                          docker-compose.yml, Caddyfile, kind-config.yaml
│   └── scripts/                        install-tools, bootstrap-argocd, aws-up, aws-down,
│                                       check-leftovers, seed-users, smoke-test, local-secrets
└── devsecops-shop-gitops/              ← REPO 2 (public): what runs in the cluster
    ├── .github/workflows/validate.yml
    ├── bootstrap/root-app.yaml         app-of-apps
    ├── platform/                       Argo CD Applications for the official charts: aws-load-balancer-controller,
    │                                   external-secrets, kyverno (+ policies), monitoring (prometheus, loki, tempo, otel-collector)
    ├── apps/{products,orders,payments,redis,db-bootstrap}/   plain manifests, identical everywhere (image tags live here)
    └── envs/{local,staging}/           shop-settings ConfigMap + objects for that place only
                                        (staging: TargetGroupBindings, ExternalSecrets, signature policy, written partly by the infra workflow;
                                         local: Postgres, mock login server, local edge)
```

---

## 13. Decision log

| # | Date | Decision | Why | Alternatives rejected |
|---|---|---|---|---|
| 1 | 2026-11-28 | AWS, ap-south-1 | Job-market demand; low latency for Oggy | Azure, GCP |
| 2 | 2026-11-28 | Polyglot e-commerce microservices | Exercises every DevSecOps topic, multi-language pipelines | Single language, simpler apps |
| 3 | 2026-11-28 | EKS + Argo CD GitOps | Most to learn; pull-based security | ECS / serverless containers |
| 4 | 2026-11-28 | Budget $10–20 total, ephemeral one-day environment | Oggy's constraint | Always-on environment |
| 5 | 2026-11-28 | GitHub + GitHub Actions with OIDC | No stored AWS keys; free security features for public repos | GitLab CI, Jenkins |
| 6 | 2026-11-28 | **API Gateway REST + Cognito + Lambda authorizer + regional WAF** | Oggy wants to learn a managed API gateway thoroughly, by configuring it | Envoy Gateway/Kong + Keycloak, HTTP API |
| 7 | 2026-11-28 | CloudFront default domain, no custom domain | No domain owned; free HTTPS | Route 53 + ACM |
| 8 | 2026-11-28 | Environments: local + one AWS staging | Cost | dev + prod on AWS |
| 9 | 2026-11-28 | Observability: OTel + Prometheus/Loki/Tempo/Grafana, keep it simple, per-request tracing | Oggy's requirement | Managed X-Ray/CloudWatch only, Datadog |
| 10 | 2026-11-28 | RDS IAM DB auth for apps and migrations; master password only for bootstrap | No passwords for apps; least privilege | App reads a password via ESO |
| 11 | 2026-11-28 | Flyway migrations as Argo CD PreSync Jobs; Squawk in CI | DB is private; schema ships with code; safe failure | Migrate from CI, on app startup, or via Terraform |
| 12 | 2026-11-28 | One RDS instance, database per service | Cost, with production-grade logical isolation | Instance per service |
| 13 | 2026-11-28 | Terraform-owned internal ALB + TargetGroupBinding | Clean ownership boundary; no orphaned ALB on destroy | ALB created by the LB controller from an Ingress |
| 14 | 2026-11-28 | Full DevSecOps toolchain (see §5.11) | Oggy's request | — |
| 15 | 2026-11-29 | Two repos (app + GitOps) | Separate jobs and permissions; avoids CI pushing to a protected `main` | Monorepo with a `gitops/` folder |
| 16 | 2026-11-29 | Argo CD bootstrapped from the laptop by a script | Keeps CI free of cluster credentials | Terraform Helm provider run from CI |
| 17 | 2026-11-29 | Admin routes use the Lambda authorizer alone (it fully verifies the JWT) | AWS allows one authorizer per method | Chaining authorizers (not possible) |
| 18 | 2026-11-29 | Same-origin API through CloudFront, no CORS headers | The browser sees one origin; CORS would only widen access | CORS allowing the CloudFront domain |
| 19 | 2026-11-29 | No PVCs / EBS; ephemeral observability storage | No orphaned volumes or costs after destroy | EBS CSI with persistent volumes |
| 20 | 2026-11-29 | Avoid Bitnami charts/images; use official images | Bitnami's free catalog changed in 2025 | Bitnami PostgreSQL/Redis charts |
| 21 | 2026-12-02 | EKS starts one minor version behind (1.36) and is upgraded to 1.37 with the app live (D13) | Oggy wants to learn cluster upgrades, a routine platform job: deprecations, version skew, control plane → nodes → add-ons, PDBs and drains. kind already runs 1.37, so the app is tested on the target version first, as a real team would | Starting on the newest version (no upgrade to practise); 1.35 → 1.37 in two hops (kubectl 1.37 is out of the ±1 skew for 1.35, and twice the time and cost) |
| 22 | 2026-12-02 | **No Helm chart of our own: plain manifests with staging values, identical on kind and staging** (Oggy's decision). Per-place differences only in `envs/<place>/`: one `shop-settings` ConfigMap + objects that exist in one place only. Same ECR image name everywhere (kind gets it via `kind load` + `IfNotPresent`). Third-party tools still come from their official charts, deployed by Argo CD | Fewer layers: the file in Git is what the cluster gets, and every service runs on kind for free before AWS | Shared Helm chart with values per service and per environment (taught up to `Chart.yaml`, then dropped); staging-only manifests with kind running only the AWS-free parts (option A: products/orders would first run on AWS, debugged at about $0.50/hour); Kustomize overlays |
| 23 | 2026-12-02 | The AWS account ID is allowed in the public **GitOps repo** (Oggy's decision); Oggy's IP and email stay out of both repos | With one set of manifests (decision 22), every `image:` line is the ECR name `<account>.dkr.ecr.ap-south-1.amazonaws.com/...`, and the TargetGroupBindings need ARNs; AWS documents account IDs as not secret (an ID alone grants no access) | Rewriting image names inside the cluster (a Kyverno mutate rule reading the registry from a ConfigMap kept out of Git): more moving parts, and the target group ARNs would still need a workaround |
| 24 | 2026-12-02 | **SQL baked into images** (Oggy's decision): `db-bootstrap` (Alpine + psql 18 + `bootstrap.sql`) and one migrations image per service (Temurin 25 JRE on Alpine + Flyway's PostgreSQL jars only + that service's `migrations/*.sql`). Built, scanned, signed and pushed like the services; the Jobs only pick the image | The SQL that runs is the SQL that passed the app repo's PR checks (squawk), versioned with the code; images come only from our ECR and are signature-checked; no second copy of the SQL in the GitOps repo. The official Flyway image (979 MB) fails the Trivy gate (26 fixable Highs in drivers we don't use); the trimmed one is 356 MB with 0 | SQL in ConfigMaps in the GitOps repo (duplicated SQL, copied on every schema change, skips squawk); the official Flyway image as is |
