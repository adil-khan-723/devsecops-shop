#!/usr/bin/env bash
#
# with-test-deps.sh: runs a command against throwaway dependencies set up like
# the real ones:
#   - Postgres with db/bootstrap/bootstrap.sql applied (roles, databases,
#     default privileges), then the service's Flyway migrations run as
#     <service>_owner;
#   - Redis with a password and no persistence (the cache).
# Everything is deleted afterwards, pass or fail.
#
# Usage
#   scripts/with-test-deps.sh <service>[,<service>...] <command> [args...]
#   scripts/with-test-deps.sh products node --test   (what `npm run test:integration` does)
#   scripts/with-test-deps.sh products,orders ...    (both databases migrated)
#
# The command gets these environment variables:
#   TEST_DB_HOST, TEST_DB_PORT            where Postgres listens (127.0.0.1, random port)
#   PRODUCTS_OWNER_PASSWORD, PRODUCTS_APP_PASSWORD,
#   ORDERS_OWNER_PASSWORD, ORDERS_APP_PASSWORD
#                                         the role passwords (random per run)
#   TEST_REDIS_HOST, TEST_REDIS_PORT, TEST_REDIS_PASSWORD
#   TEST_DB_CA_FILE        the CA that signed Postgres' TLS certificate (like
#                          RDS's CA bundle); the certificate is valid for
#                          "localhost" only, not "127.0.0.1"
#   TEST_DB_WRONG_CA_FILE  an unrelated CA, for "must be refused" tests
#
# Needs: docker. Data lives in RAM (tmpfs), so it's fast and leaves nothing on disk.

set -euo pipefail

# Same images as local/docker-compose.yml (P1.8). Postgres 18: the newest major
# version RDS supports outside its preview environment (2026-11-29).
PG_IMAGE="postgres:18.7-trixie@sha256:64c8b0d31e4ab6ea665e8426ea406a94bf52de3c05b3a4a8bf713704eefa9328"
FLYWAY_IMAGE="flyway/flyway:13.13.0-alpine@sha256:ebea270d71794bf0fd2bd4d0282dd12be324d0efc0a55a81c0f654180591c124"
REDIS_IMAGE="redis:8.12.0-trixie@sha256:56a1737794e36c3ebe8a4544a8ab421af3ab1a6488fb2238aec228c404933fed"

die() { printf 'with-test-deps: %s\n' "$*" >&2; exit 2; }
log() { printf 'with-test-deps: %s\n' "$*" >&2; }

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
(( $# >= 2 )) || die "usage: $0 <service>[,<service>...] <command> [args...]"
IFS=, read -r -a services <<< "$1"; shift
for svc in "${services[@]}"; do
  [[ -d "$ROOT/services/$svc/migrations" ]] || die "no migrations folder at services/$svc/migrations"
done

name="shop-testdeps-$$"
tmp="$(mktemp -d)"  # private (0700) folder for the Redis config file
cleanup() {
  docker rm -f "$name" "$name-redis" >/dev/null 2>&1 || true
  docker network rm "$name" >/dev/null 2>&1 || true
  rm -rf "$tmp"
}
trap cleanup EXIT

# Random passwords for this run only. Exported, so containers get them with
# `-e NAME` (value taken from the environment, never on a command line).
randpw() { head -c 24 /dev/urandom | base64 | tr -d '/+='; }
export POSTGRES_PASSWORD PRODUCTS_OWNER_PASSWORD PRODUCTS_APP_PASSWORD ORDERS_OWNER_PASSWORD ORDERS_APP_PASSWORD
POSTGRES_PASSWORD="$(randpw)"
PRODUCTS_OWNER_PASSWORD="$(randpw)"; PRODUCTS_APP_PASSWORD="$(randpw)"
ORDERS_OWNER_PASSWORD="$(randpw)";   ORDERS_APP_PASSWORD="$(randpw)"
export TEST_REDIS_PASSWORD; TEST_REDIS_PASSWORD="$(randpw)"

# TLS, like RDS: a throwaway CA signs a server certificate for "localhost"
# only. Clients that verify (sslmode verify-full) need the CA and the right
# hostname. (Plain connections still work, for the tests that don't use TLS.)
certs="$tmp/pgcerts"; mkdir -p "$certs"
openssl_quiet() { openssl "$@" 2>/dev/null; }
openssl_quiet req -x509 -newkey rsa:2048 -nodes -days 1 -subj "/CN=shop test CA" -keyout "$certs/ca.key" -out "$certs/ca.crt"
openssl_quiet req -x509 -newkey rsa:2048 -nodes -days 1 -subj "/CN=unrelated CA" -keyout "$certs/wrong-ca.key" -out "$certs/wrong-ca.crt"
openssl_quiet req -newkey rsa:2048 -nodes -subj "/CN=localhost" -keyout "$certs/server.key" -out "$certs/server.csr"
printf 'subjectAltName=DNS:localhost\n' > "$certs/san.ext"
openssl_quiet x509 -req -in "$certs/server.csr" -CA "$certs/ca.crt" -CAkey "$certs/ca.key" -CAcreateserial -days 1 \
  -extfile "$certs/san.ext" -out "$certs/server.crt"
[[ -s "$certs/server.crt" ]] || die "could not create the test TLS certificates (is openssl installed?)"

log "starting Postgres ($PG_IMAGE, TLS on)"
docker network create "$name" >/dev/null
# Postgres refuses a private key that others can read, so the key is copied
# to a postgres-owned 0600 file before the normal entrypoint starts.
docker run -d --name "$name" --network "$name" --network-alias pg \
  -e POSTGRES_PASSWORD -p 127.0.0.1::5432 \
  --tmpfs /var/lib/postgresql:rw,size=512m \
  -v "$certs:/certs-src:ro" \
  --entrypoint bash "$PG_IMAGE" -c '
    install -d -o postgres -g postgres -m 0700 /var/lib/postgresql/certs
    install -o postgres -g postgres -m 0600 /certs-src/server.key /certs-src/server.crt /var/lib/postgresql/certs/
    exec docker-entrypoint.sh postgres -c ssl=on \
      -c ssl_cert_file=/var/lib/postgresql/certs/server.crt -c ssl_key_file=/var/lib/postgresql/certs/server.key' >/dev/null
export TEST_DB_CA_FILE="$certs/ca.crt" TEST_DB_WRONG_CA_FILE="$certs/wrong-ca.crt"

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

for svc in "${services[@]}"; do
  log "flyway migrate ($svc, as ${svc}_owner)"
  owner_pw_var="${svc^^}_OWNER_PASSWORD"
  export FLYWAY_PASSWORD="${!owner_pw_var}"
  docker run --rm --network "$name" \
    -v "$ROOT/services/$svc/migrations:/flyway/migrations:ro" \
    -e FLYWAY_LOCATIONS=filesystem:/flyway/migrations \
    -e FLYWAY_URL="jdbc:postgresql://pg:5432/$svc" \
    -e FLYWAY_USER="${svc}_owner" \
    -e FLYWAY_PASSWORD \
    -e REDGATE_DISABLE_TELEMETRY=true \
    "$FLYWAY_IMAGE" -q migrate
  unset FLYWAY_PASSWORD
done

log "starting Redis ($REDIS_IMAGE)"
# The password goes in a config file, not on redis-server's command line
# (where `ps` inside the container would show it). No persistence, like the
# real one: it's a cache, losing it is harmless.
printf 'requirepass %s\nsave ""\nappendonly no\n' "$TEST_REDIS_PASSWORD" > "$tmp/redis.conf"
chmod 644 "$tmp/redis.conf" # readable by the container's redis user; the folder itself stays private
docker run -d --name "$name-redis" --network "$name" -p 127.0.0.1::6379 \
  -v "$tmp/redis.conf:/usr/local/etc/redis/redis.conf:ro" \
  "$REDIS_IMAGE" redis-server /usr/local/etc/redis/redis.conf >/dev/null
for _ in $(seq 1 40); do
  docker exec -e REDISCLI_AUTH="$TEST_REDIS_PASSWORD" "$name-redis" redis-cli ping 2>/dev/null | grep -q PONG && break
  sleep 0.25
done
export TEST_REDIS_HOST=127.0.0.1
TEST_REDIS_PORT="$(docker port "$name-redis" 6379/tcp | head -1 | sed 's/.*://')"
export TEST_REDIS_PORT

export TEST_DB_HOST=127.0.0.1
TEST_DB_PORT="$(docker port "$name" 5432/tcp | head -1 | sed 's/.*://')"
export TEST_DB_PORT

log "running: $*"
"$@"
