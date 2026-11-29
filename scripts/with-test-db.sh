#!/usr/bin/env bash
#
# with-test-db.sh: runs a command against a throwaway Postgres that is set up
# like the real one: db/bootstrap/bootstrap.sql applied (roles, databases,
# default privileges), then the service's Flyway migrations run as
# <service>_owner. Everything is deleted afterwards, pass or fail.
#
# Usage
#   scripts/with-test-db.sh <service> <command> [args...]
#   scripts/with-test-db.sh products node --test        (what `npm run test:db` does)
#
# The command gets these environment variables:
#   TEST_DB_HOST, TEST_DB_PORT            where Postgres listens (127.0.0.1, random port)
#   PRODUCTS_OWNER_PASSWORD, PRODUCTS_APP_PASSWORD,
#   ORDERS_OWNER_PASSWORD, ORDERS_APP_PASSWORD
#                                         the role passwords (random per run)
#
# Needs: docker. The database lives in RAM (tmpfs), so it's fast and leaves nothing on disk.

set -euo pipefail

# Same images as local/docker-compose.yml (P1.8). Postgres 18: the newest major
# version RDS supports outside its preview environment (2026-11-29).
PG_IMAGE="postgres:18.7-trixie@sha256:64c8b0d31e4ab6ea665e8426ea406a94bf52de3c05b3a4a8bf713704eefa9328"
FLYWAY_IMAGE="flyway/flyway:13.13.0-alpine@sha256:ebea270d71794bf0fd2bd4d0282dd12be324d0efc0a55a81c0f654180591c124"

die() { printf 'with-test-db: %s\n' "$*" >&2; exit 2; }
log() { printf 'with-test-db: %s\n' "$*" >&2; }

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
(( $# >= 2 )) || die "usage: $0 <service> <command> [args...]"
svc="$1"; shift
migrations="$ROOT/services/$svc/migrations"
[[ -d "$migrations" ]] || die "no migrations folder at services/$svc/migrations"

name="shop-testdb-$svc-$$"
cleanup() {
  docker rm -f "$name" >/dev/null 2>&1 || true
  docker network rm "$name" >/dev/null 2>&1 || true
}
trap cleanup EXIT

# Random passwords for this run only. Exported, so containers get them with
# `-e NAME` (value taken from the environment, never on a command line).
randpw() { head -c 24 /dev/urandom | base64 | tr -d '/+='; }
export POSTGRES_PASSWORD PRODUCTS_OWNER_PASSWORD PRODUCTS_APP_PASSWORD ORDERS_OWNER_PASSWORD ORDERS_APP_PASSWORD
POSTGRES_PASSWORD="$(randpw)"
PRODUCTS_OWNER_PASSWORD="$(randpw)"; PRODUCTS_APP_PASSWORD="$(randpw)"
ORDERS_OWNER_PASSWORD="$(randpw)";   ORDERS_APP_PASSWORD="$(randpw)"

log "starting Postgres ($PG_IMAGE)"
docker network create "$name" >/dev/null
docker run -d --name "$name" --network "$name" --network-alias pg \
  -e POSTGRES_PASSWORD -p 127.0.0.1::5432 \
  --tmpfs /var/lib/postgresql:rw,size=512m \
  "$PG_IMAGE" >/dev/null

# pg_isready over TCP: during first-start initialisation the image runs a
# temporary server on the Unix socket only, so a socket check would pass too early.
for _ in $(seq 1 60); do
  docker exec "$name" pg_isready -q -h 127.0.0.1 -U postgres && break
  sleep 0.5
done
docker exec "$name" pg_isready -q -h 127.0.0.1 -U postgres || die "Postgres did not become ready"

bootstrap() {
  docker exec -i -e PRODUCTS_OWNER_PASSWORD -e PRODUCTS_APP_PASSWORD -e ORDERS_OWNER_PASSWORD -e ORDERS_APP_PASSWORD \
    "$name" psql -q -X -v ON_ERROR_STOP=1 -v auth_mode=password -U postgres -d postgres -f - \
    < "$ROOT/db/bootstrap/bootstrap.sql"
}
log "bootstrap.sql (run twice: the second run proves it's idempotent)"
bootstrap >/dev/null
bootstrap >/dev/null

log "flyway migrate ($svc, as ${svc}_owner)"
owner_pw_var="${svc^^}_OWNER_PASSWORD"
export FLYWAY_PASSWORD="${!owner_pw_var}"
docker run --rm --network "$name" \
  -v "$migrations:/flyway/migrations:ro" \
  -e FLYWAY_LOCATIONS=filesystem:/flyway/migrations \
  -e FLYWAY_URL="jdbc:postgresql://pg:5432/$svc" \
  -e FLYWAY_USER="${svc}_owner" \
  -e FLYWAY_PASSWORD \
  -e REDGATE_DISABLE_TELEMETRY=true \
  "$FLYWAY_IMAGE" -q migrate
unset FLYWAY_PASSWORD

export TEST_DB_HOST=127.0.0.1
TEST_DB_PORT="$(docker port "$name" 5432/tcp | head -1 | sed 's/.*://')"
export TEST_DB_PORT

log "running: $*"
"$@"
