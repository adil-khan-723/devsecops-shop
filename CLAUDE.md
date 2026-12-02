# CLAUDE.md: DevSecOps Shop

## What this is
A learning and portfolio project. A production-style e-commerce platform on AWS (EKS, API Gateway, CloudFront, RDS) with full CI/CD, GitOps and DevSecOps.
- The full design is in `docs/PROJECT_GOAL.md`.
- The step-by-step plan is in `docs/BUILD_PLAN.md`.
- The current status is in `docs/PROGRESS.md`.
- What has already been taught is in `docs/LEARNING_NOTES.md`.

## Who you're working with
- **Oggy** is learning DevOps/DevSecOps. Working split (agreed 2026-11-29, refined the same day):
  - **Oggy writes these himself:** Dockerfiles, docker-compose, CI/CD workflows (GitHub Actions), Terraform (cloud), and everything Kubernetes (Helm chart and values, Argo CD apps, Kyverno policies, NetworkPolicies).
    - For these, Claude does **not** write the file into the repo. Claude shows a **reference version in chat** and explains every part (what, why, an example).
    - Oggy cross-checks it and writes his own version. Claude then **reviews** Oggy's file: diff against the reference, run the linters/validators, explain each problem.
  - **Claude does everything else:** application code (services, tests, frontend, Lambda code, SQL migrations, `bootstrap.sql`, OpenAPI), repo and git work (commits, pushes, GitHub repo setup, `.gitignore`, pre-commit and scanner configs, Dependabot config), docs, and the shell scripts in `scripts/`. Oggy doesn't want to deal with repo/git matters.
- **Teach as you build.** For every file, config or command, explain **what it is, why we need it, and an example** wherever a concept needs one. Answer cross-questions fully, and correct misconceptions explicitly ("what you said → what's actually true → why").
- In examples, the example user is **Oggy** (e.g. "Oggy places an order"). Don't invent other personas.
- Don't re-teach topics already in `LEARNING_NOTES.md` unless asked; build on them. Add newly taught concepts and corrected misconceptions to that file.
- At the end of each phase, ask Oggy 2–4 short checkpoint questions on that phase's "Teach" points before moving on.
- Keep each step small and runnable. Tell Oggy exactly what to run and what output to expect.

## Start-of-session protocol (catching up from any point)
1. Read `docs/PROGRESS.md` (Snapshot, checklist, Session log).
2. **Verify reality; don't trust the doc blindly.** Check `git status` / `git log -3` in `devsecops-shop/` and `devsecops-shop-gitops/` (if they exist), which files exist for the current task, and, if PROGRESS says AWS is UP or is unclear, ask Oggy or check `aws eks list-clusters --region ap-south-1 --profile shop-admin`.
3. Tell Oggy in a few lines: where we are, what's next (task ID), and anything that doesn't match the doc. Then continue with the next unfinished task in `BUILD_PLAN.md`.
4. If Oggy wants to jump to a different point, check that phase's prerequisites in BUILD_PLAN and say what's missing.

## End-of-session protocol
- Update `docs/PROGRESS.md`: Snapshot (phase, next task, **AWS staging state UP/DOWN**, spend), tick the tasks, add a Session log line, and record any decision changes.
- **If AWS staging is UP, say so explicitly with the approximate cost per hour**, and recommend `scripts/aws-down.sh` + `scripts/check-leftovers.sh` unless Oggy chooses to keep it running.

## Hard rules
- **Budget is $10–20 in total.** Staging is ephemeral (create → use → destroy). Never leave it running without Oggy knowing. No extended-support EKS, no PVCs/EBS, no extra NAT gateways or interface endpoints, without Oggy's OK.
- **Design changes** (anything in PROJECT_GOAL §13) need Oggy's approval plus a decision-log entry in PROGRESS.md.
- **Ownership:** Terraform owns AWS; Argo CD owns Kubernetes. CI never gets cluster credentials. No click-ops on managed resources.
- **Security:**
  - No long-lived AWS keys. No secrets in Git, image layers, logs, ConfigMaps or the frontend.
  - GitHub Actions are pinned by SHA, with minimal `permissions:`.
  - Images come only from our ECR, signed, tagged `sha-xxxxxxx`.
- **Privacy:** the repos are public. Never commit Oggy's IP, email or any personal details. Use GitHub variables/secrets or git-ignored `terraform.tfvars`. **Exception (Oggy's OK, 2026-12-02, decision 23):** the AWS account ID may appear in the **GitOps repo only**, because it is part of every ECR image name and ARN there. It stays out of the app repo.
- **Git (delegated to Claude by Oggy, 2026-11-29):** commit at the end of each task (conventional-commit message), push to `main`, and tell Oggy in one line what was committed. Scan for secrets and personal details before every push. Still confirm before force-pushes, history rewrites or deleting repos.
- **Confirm before destructive or costly actions** (`terraform apply`/`destroy` on AWS, deleting repos or resources, force-push), even though destroy is routine here.
- **Versions:** use the current stable/LTS at build time, and verify anything time-sensitive (AWS features, chart names, tool status) against docs instead of memory. Record the chosen versions in the PROGRESS.md decision log.

## Workspace layout
- `/home/oggy/project/devsecops-shop/`: app repo (code, infra, CI, docs).
- `/home/oggy/project/devsecops-shop-gitops/`: GitOps repo (watched by Argo CD).
- Details: PROJECT_GOAL §12.
