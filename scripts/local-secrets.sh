#!/usr/bin/env bash
#
# local-secrets.sh: creates the passwords the LOCAL stack needs, as files in
# local/secrets/ (git-ignored). docker-compose mounts them into the containers
# as /run/secrets/<name>; the services read them via *_FILE variables.
#
# Nothing here is used outside your laptop: on AWS the databases use IAM tokens
# (no passwords) and the Redis password lives in Secrets Manager.
#
# Usage
#   scripts/local-secrets.sh            create the missing ones (existing ones are kept)
#   scripts/local-secrets.sh --force    replace all of them (then: docker compose down -v,
#                                       because Postgres only reads its admin password on
#                                       the very first start)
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
case "${1:-}" in
  --force) force=true ;;
  "") ;;
  -h|--help) sed -n '2,20p' "$0" | sed 's/^# \{0,1\}//'; exit 0 ;;
  *) echo "unknown option: $1 (use --force or nothing)" >&2; exit 2 ;;
esac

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
