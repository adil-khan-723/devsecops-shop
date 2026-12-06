#!/usr/bin/env bash
#
# local-secrets.sh: creates the passwords the LOCAL stack needs, as files in
# local/secrets/ (git-ignored). docker-compose mounts them into the containers
# as /run/secrets/<name>; the services read them via *_FILE variables.
# With --kind, the same passwords are also loaded into the local kind cluster
# as Kubernetes Secrets in namespace shop (names and keys match what the
# manifests in the GitOps repo expect; on staging, External Secrets creates
# Secrets with the same names from Secrets Manager).
#
# Nothing here is used outside your laptop: on AWS the databases use IAM tokens
# (no passwords) and the Redis password lives in Secrets Manager.
#
# Usage
#   scripts/local-secrets.sh            create the missing ones (existing ones are kept)
#   scripts/local-secrets.sh --force    replace all of them (then: docker compose down -v,
#                                       because Postgres only reads its admin password on
#                                       the very first start)
#   scripts/local-secrets.sh --kind     also create/update the Secrets in kind (context
#                                       kind-shop only). After a --force, restart the pods
#                                       that use them: they read the password at startup.
#                                       Postgres on kind also keeps its old admin password
#                                       until its volume is deleted (PVC data-postgres-0).
#
# Permissions
#   folder 0700: only you can list or open it on this machine.
#   files  0644: the containers run as other users (65532, postgres, redis) and
#                must be able to read the file docker-compose mounts. With 0600
#                they stop at startup with "permission denied".

set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
DIR="$ROOT/local/secrets"
NAMES=(postgres_password products_owner_password products_app_password orders_owner_password orders_app_password redis_password)

force=false
kind=false
for arg in "$@"; do
  case "$arg" in
    --force) force=true ;;
    --kind) kind=true ;;
    -h|--help) sed -n '2,29p' "$0" | sed 's/^# \{0,1\}//'; exit 0 ;;
    *) echo "unknown option: $arg (use --force and/or --kind)" >&2; exit 2 ;;
  esac
done

umask 077
mkdir -p "$DIR"
chmod 700 "$DIR"

# 16 random bytes from the kernel's generator, written as 32 hex characters
# (128 bits): no quoting problems in config files or connection strings.
# (Not `tr < /dev/urandom | head`: head closing the pipe kills tr with SIGPIPE,
# which `set -o pipefail` turns into a failed script.)
random_password() { od -An -tx1 -N16 /dev/urandom | tr -d ' \n'; }

created=0
for name in "${NAMES[@]}"; do
  file="$DIR/$name"
  if [[ -s "$file" && $force == false ]]; then
    continue
  fi
  random_password > "$file.tmp"
  mv "$file.tmp" "$file"
  created=$((created + 1))
done
chmod 644 "$DIR"/*

echo "local secrets in local/secrets/: ${#NAMES[@]} files, $created new"

# ---- kind: Kubernetes Secrets in namespace shop ------------------------------
# Each entry: <Secret name>:<key>:<file in local/secrets/>. The key becomes the
# file name when a pod mounts the Secret (redis → /run/secrets/redis/password).
KIND_CONTEXT=kind-shop
KIND_SECRETS=(
  "redis:password:redis_password"
  "postgres:password:postgres_password"
  # One Secret per database role (name = role, with _ → -), so each pod mounts
  # only its own: products pods products-app, the products migration Job
  # products-owner, db-bootstrap all four. Staging has none of these: the roles
  # log in with IAM tokens there.
  "products-owner:password:products_owner_password"
  "products-app:password:products_app_password"
  "orders-owner:password:orders_owner_password"
  "orders-app:password:orders_app_password"
)

if [[ $kind == true ]]; then
  # Always the local cluster, named explicitly: never whatever kubectl's
  # current context happens to be (that could be EKS one day).
  if ! kubectl --context "$KIND_CONTEXT" get namespace shop >/dev/null 2>&1; then
    echo "kind: context $KIND_CONTEXT or namespace shop not found (is the kind cluster up?)" >&2
    exit 1
  fi
  for entry in "${KIND_SECRETS[@]}"; do
    IFS=: read -r secret key file <<<"$entry"
    # create --dry-run | apply = create if missing, update if it exists.
    # The value goes from the file straight to the API server (never on the
    # command line, where `ps` could show it).
    kubectl --context "$KIND_CONTEXT" -n shop create secret generic "$secret" \
      --from-file="$key=$DIR/$file" --dry-run=client -o yaml |
      kubectl --context "$KIND_CONTEXT" apply -f - >/dev/null
    echo "kind: Secret shop/$secret (key: $key) is up to date"
  done
fi
