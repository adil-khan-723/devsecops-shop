#!/usr/bin/env bash
#
# kind-load.sh: puts our images into the local kind cluster under the exact
# names the GitOps manifests use (decision 22), so the same YAML runs on kind
# and on EKS. kind never pulls from ECR: the pods find the image already on the
# node (imagePullPolicy: IfNotPresent).
#
# For every `image: …/shop/<name>:sha-<7 hex>` line in the GitOps repo, it
#   1. builds that image from exactly the commit named in the tag (git archive of
#      that commit's folder → docker build), so the tag never lies about the code,
#   2. tags it with the full name from the manifest,
#   3. `kind load`s it into every node of the cluster.
# An image already in local Docker under that name is not rebuilt, and one that
# every node already has is not loaded again (same tag = same commit = same
# content). kind's own "already present" check compares Docker's image ID with
# containerd's, which differ with Docker's containerd image store, so it would
# copy every image again on every run.
#
# Usage
#   scripts/kind-load.sh              load every image the GitOps repo references
#   scripts/kind-load.sh payments     only these images (names as in shop/<name>)
#   scripts/kind-load.sh --tags       print the tag each image's source is at now
#                                     (what to write in a manifest), load nothing
#
# Settings (environment)
#   GITOPS_DIR    the GitOps repo (default: ../devsecops-shop-gitops next to this repo)
#   KIND_CLUSTER  the kind cluster (default: shop, i.e. context kind-shop)
#
# The tag of an image is the last commit that changed its folder (CI does the
# same in main.yml): sha- + the first 7 characters of that commit.

set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
GITOPS_DIR="${GITOPS_DIR:-$ROOT/../devsecops-shop-gitops}"
[[ -d $GITOPS_DIR ]] && GITOPS_DIR="$(cd "$GITOPS_DIR" && pwd)"
KIND_CLUSTER="${KIND_CLUSTER:-shop}"

# Image name (shop/<name>) → build context in this repo.
declare -A CONTEXT=(
  [payments]=services/payments
  [products]=services/products
  [orders]=services/orders
  [db-bootstrap]=db/bootstrap
  [products-migrations]=services/products/migrations
  [orders-migrations]=services/orders/migrations
)
ORDER=(payments products orders db-bootstrap products-migrations orders-migrations)

die() { echo "kind-load: $*" >&2; exit 1; }

source_tag() { # $1 = context folder → sha-xxxxxxx of the last commit touching it
  local commit
  commit="$(git -C "$ROOT" log -1 --format=%H -- "$1")"
  [[ -n $commit ]] || die "no commit touches $1 yet (commit it first)"
  echo "sha-${commit:0:7}"
}

if [[ ${1:-} == --tags ]]; then
  for name in "${ORDER[@]}"; do
    printf '%-22s %s\n' "$name" "$(source_tag "${CONTEXT[$name]}")"
  done
  exit 0
fi
case "${1:-}" in -h|--help) sed -n '2,30p' "$0" | sed 's/^# \{0,1\}//'; exit 0 ;; esac

[[ -d $GITOPS_DIR ]] || die "GitOps repo not found at $GITOPS_DIR (set GITOPS_DIR)"
kind get clusters 2>/dev/null | grep -qx "$KIND_CLUSTER" || die "kind cluster '$KIND_CLUSTER' is not running"
mapfile -t nodes < <(kind get nodes --name "$KIND_CLUSTER")

# Every distinct image reference to one of our images, from the YAML files.
mapfile -t refs < <(grep -rhoE --include='*.yaml' 'image: *[^ ]+/shop/[a-z0-9-]+:sha-[0-9a-f]{7}' "$GITOPS_DIR" |
  sed -E 's/^image: *//' | sort -u)
[[ ${#refs[@]} -gt 0 ]] || die "no shop images found in $GITOPS_DIR"

wanted=("$@")
loaded=0
for ref in "${refs[@]}"; do
  name="${ref##*/shop/}"; name="${name%%:*}"
  tag="${ref##*:}"
  if [[ ${#wanted[@]} -gt 0 ]] && [[ ! " ${wanted[*]} " == *" $name "* ]]; then continue; fi
  ctx="${CONTEXT[$name]:-}"
  [[ -n $ctx ]] || die "$ref: unknown image '$name' (add it to CONTEXT in this script)"

  now="$(source_tag "$ctx")"
  [[ $tag == "$now" ]] || echo "note: $name is at $tag in the manifest, but its source is now at $now (update the manifest to deploy the newer code)"

  if docker image inspect "$ref" >/dev/null 2>&1; then
    echo "== $name: $tag already built"
  else
    commit="$(git -C "$ROOT" rev-parse --verify --quiet "${tag#sha-}^{commit}")" ||
      die "$name: commit ${tag#sha-} not found in this repo (git pull?)"
    echo "== $name: building $tag from $ctx at ${commit:0:7}"
    git -C "$ROOT" archive --format=tar "$commit:$ctx" | docker build --quiet --tag "$ref" - >/dev/null
  fi
  missing=0
  for node in "${nodes[@]}"; do
    docker exec "$node" crictl inspecti -q "$ref" >/dev/null 2>&1 || missing=$((missing + 1))
  done
  if [[ $missing -eq 0 ]]; then
    echo "   already on all ${#nodes[@]} nodes"
  else
    kind load docker-image --name "$KIND_CLUSTER" "$ref" 2>&1 | sed 's/^/   /'
  fi
  loaded=$((loaded + 1))
done

[[ ${#wanted[@]} -eq 0 || $loaded -gt 0 ]] || die "none of '${wanted[*]}' is referenced in $GITOPS_DIR"
echo "kind-load: $loaded image(s) in cluster $KIND_CLUSTER"
