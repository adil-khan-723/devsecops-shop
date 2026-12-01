#!/usr/bin/env bash
#
# install-tools.sh: installs the command-line tools this project needs.
#
# How it works
#   - Every tool is downloaded at a PINNED version (table below).
#   - Every download is checked against a PINNED SHA-256 hash before it is
#     installed. If the hash doesn't match, the script stops and installs nothing.
#   - Tools go into your home folder (~/.local/bin), so no sudo is needed.
#   - Tools already at the pinned version are skipped, so it is safe to re-run.
#
# Usage
#   scripts/install-tools.sh               install everything
#   scripts/install-tools.sh helm kind     install only these
#   scripts/install-tools.sh --list        show the pinned versions
#
# Upgrading a tool (do it in a PR, so the change gets reviewed)
#   1. Change its *_VERSION below.
#   2. Take the new hash from the project's official checksum file (the URL
#      pattern is in that tool's install_ function). For the AWS CLI there is
#      no checksum file: verify the PGP signature first (see install_aws).
#   3. Replace its *_SHA256 and re-run the script.
#
# Not managed here (already installed from Ubuntu packages):
#   git, docker, jq, curl, unzip, pipx

set -euo pipefail

# ---------------------------------------------------------------------------
# Pinned versions and hashes (recorded 2026-11-29, linux x86_64)
# ---------------------------------------------------------------------------
AWS_VERSION="2.42.5"
AWS_SHA256="7694a5b0bdd31ddccdbe9c103849cfe1a2aa4b4768e803a50ae94610aa970800"

TERRAFORM_VERSION="1.17.2"
TERRAFORM_SHA256="e6f16b2f0b137ee5729caa8c4e79a3bae4ee261acd198a1fcfa8584a6296605b"

KUBECTL_VERSION="1.37.3"   # must stay within 1 minor version of our clusters (kind + EKS)
KUBECTL_SHA256="9a1b55af2795b25dd288dbef62387db9b5530087ab918d28c6ad067f2e3cb07c"

HELM_VERSION="4.3.2"
HELM_SHA256="d1c0278d46beab79582d7e50f5b3dc206944ba8e577cde618513fd07daa53983"

KIND_VERSION="0.33.0"
KIND_SHA256="aee6151561422756b764a4ae28e7f44cda5af5a9eead3cc9985112b1de8d8e0d"

ARGOCD_VERSION="3.6.3"
ARGOCD_SHA256="3750cd7ed2a2ef05c640344b86f29aa99c9783e847c8f326c81e3900ad39412b"

GH_VERSION="2.106.0"
GH_SHA256="a476449fa9625413c54a3734eded62e9e480e49f421ff08e7f3b3879c059a033"

YQ_VERSION="4.54.3"
YQ_SHA256="129534601871538efe0ba4c5e62a34fb1d5f469bcb975c4fddeb467d82974973"

TRIVY_VERSION="0.76.2"
TRIVY_SHA256="bc0fc726e017b8927a62b2d3531d7a84ee01769daf5c99ed866dced54089fdbf"

COSIGN_VERSION="3.1.6"
COSIGN_SHA256="318a99ade4156a0c4113aa983b46c0a0830fa7896a096c63121ee47b610a94c6"

# Go toolchain: builds and tests the payments service (added 2026-11-29, P1.2).
GO_VERSION="1.27.4"
GO_SHA256="7226736c2339719cda28fbf3a54d71aa63bcefe376e98cef00034268dab24840"

# Node.js (current Active LTS, "Lithium"): builds and tests the products service (added P1.3).
NODE_VERSION="26.13.1"
NODE_SHA256="518674de2b621728a5e4486f5fb3b7d2900bb3cc4aa97969edaa463db99f9778"

# uv: Python package and project manager (lock file with hashes, pinned
# Python versions). Builds and tests the orders service (added P1.4).
UV_VERSION="0.13.10"
UV_SHA256="bf65ac1a0af10f92c522d91ac096c7c0a39657647b155577e7836c2cbbb4526c"

# hadolint: Dockerfile linter, used by pre-commit and for reviews (added P1.9).
HADOLINT_VERSION="2.15.1"
HADOLINT_SHA256="c7187db94eeeeca956519a6af171adc31453941a1e777961f6e680f697c8c507"

# squawk: linter for Postgres migrations (locks, unsafe changes), used by pr.yml
# on changed migrations (added P2.1).
SQUAWK_VERSION="2.74.0"
SQUAWK_SHA256="62e2df12169cfdc77bb5f151261cdce419db9b72c49816d6fbcc421314bf1083"

# pre-commit is a Python tool, installed from PyPI with pipx (its own isolated
# virtualenv). The version is pinned, and PyPI never lets a published file be
# replaced. Its dependencies are resolved at install time, which is acceptable
# for a local developer tool.
PRE_COMMIT_VERSION="4.7.0"

ALL_TOOLS=(aws terraform kubectl helm kind argocd gh yq pre-commit trivy cosign go node uv hadolint squawk)

# Where things get installed. Overridable, e.g. to test in a throwaway folder.
BIN_DIR="${BIN_DIR:-$HOME/.local/bin}"
AWS_INSTALL_DIR="${AWS_INSTALL_DIR:-$HOME/.local/aws-cli}"
GO_INSTALL_DIR="${GO_INSTALL_DIR:-$HOME/.local/go}"
NODE_INSTALL_DIR="${NODE_INSTALL_DIR:-$HOME/.local/node}"

# ---------------------------------------------------------------------------
# Helpers
# ---------------------------------------------------------------------------
log()  { printf '\n\033[1;34m==>\033[0m %s\n' "$*"; }
ok()   { printf '    \033[32mok\033[0m  %s\n' "$*"; }
warn() { printf '    \033[33mwarn\033[0m %s\n' "$*"; }
die()  { printf '\n\033[1;31mERROR:\033[0m %s\n' "$*" >&2; exit 1; }

# download URL DEST: HTTPS only (also on redirects), TLS 1.2+, fail on HTTP errors.
download() {
  curl --fail --silent --show-error --location \
       --proto '=https' --tlsv1.2 --retry 3 \
       --output "$2" "$1"
}

# verify FILE EXPECTED_SHA256: stop everything if the hash doesn't match.
verify() {
  local actual
  actual="$(sha256sum "$1" | awk '{print $1}')"
  if [[ "$actual" != "$2" ]]; then
    die "checksum MISMATCH for $(basename "$1")
    expected: $2
    got:      $actual
  The downloaded file is NOT the one we pinned, so it was not installed.
  Don't work around this. Find out why (wrong version? tampered download?)."
  fi
  ok "sha256 verified"
}

# already NAME VERSION CMD...: true if NAME exists and CMD's output mentions VERSION.
already() {
  local name="$1" version="$2" out; shift 2
  command -v "$name" >/dev/null 2>&1 || return 1
  out="$("$@" 2>&1 || true)"
  if [[ "$out" == *"$version"* ]]; then
    ok "already at $version, skipping"
    return 0
  fi
  return 1
}

install_bin() {   # install_bin SRC NAME
  install -m 0755 "$1" "$BIN_DIR/$2"
  ok "installed $BIN_DIR/$2"
}

# ---------------------------------------------------------------------------
# One function per tool
# ---------------------------------------------------------------------------
install_aws() {
  already aws "aws-cli/$AWS_VERSION" aws --version && return 0
  # AWS publishes no checksum file, only a PGP signature (<zip>.sig). The hash
  # above was recorded after verifying that signature with the AWS CLI Team key
  # (fingerprint FB5D B77F D5C1 18B8 0511 ADA8 A631 0ACC 4672 475C, from the
  # AWS CLI install docs). Do the same when upgrading.
  local f="$TMP/awscli.zip"
  download "https://awscli.amazonaws.com/awscli-exe-linux-x86_64-${AWS_VERSION}.zip" "$f"
  verify "$f" "$AWS_SHA256"
  unzip -q "$f" -d "$TMP/awscli"
  "$TMP/awscli/aws/install" --install-dir "$AWS_INSTALL_DIR" --bin-dir "$BIN_DIR" --update >/dev/null
  ok "installed $BIN_DIR/aws (files in $AWS_INSTALL_DIR)"
}

install_terraform() {
  already terraform "v$TERRAFORM_VERSION" env CHECKPOINT_DISABLE=1 terraform version && return 0
  # Checksums: https://releases.hashicorp.com/terraform/<v>/terraform_<v>_SHA256SUMS
  # (that file is PGP-signed by HashiCorp; the hash above came from a verified copy)
  local f="$TMP/terraform.zip"
  download "https://releases.hashicorp.com/terraform/${TERRAFORM_VERSION}/terraform_${TERRAFORM_VERSION}_linux_amd64.zip" "$f"
  verify "$f" "$TERRAFORM_SHA256"
  unzip -q -o "$f" terraform -d "$TMP/terraform"
  install_bin "$TMP/terraform/terraform" terraform
}

install_kubectl() {
  already kubectl "v$KUBECTL_VERSION" kubectl version --client && return 0
  # Checksum: same URL + ".sha256"
  local f="$TMP/kubectl"
  download "https://dl.k8s.io/release/v${KUBECTL_VERSION}/bin/linux/amd64/kubectl" "$f"
  verify "$f" "$KUBECTL_SHA256"
  install_bin "$f" kubectl
}

install_helm() {
  already helm "v$HELM_VERSION" helm version && return 0
  # Checksum: same URL + ".sha256sum"
  local f="$TMP/helm.tar.gz"
  download "https://get.helm.sh/helm-v${HELM_VERSION}-linux-amd64.tar.gz" "$f"
  verify "$f" "$HELM_SHA256"
  mkdir -p "$TMP/helm"
  tar -xzf "$f" -C "$TMP/helm" linux-amd64/helm
  install_bin "$TMP/helm/linux-amd64/helm" helm
}

install_kind() {
  already kind "v$KIND_VERSION" kind version && return 0
  # Checksum: same URL + ".sha256sum"
  local f="$TMP/kind"
  download "https://github.com/kubernetes-sigs/kind/releases/download/v${KIND_VERSION}/kind-linux-amd64" "$f"
  verify "$f" "$KIND_SHA256"
  install_bin "$f" kind
}

install_argocd() {
  already argocd "v$ARGOCD_VERSION" argocd version --client --short && return 0
  # Checksums: .../releases/download/v<v>/cli_checksums.txt
  local f="$TMP/argocd"
  download "https://github.com/argoproj/argo-cd/releases/download/v${ARGOCD_VERSION}/argocd-linux-amd64" "$f"
  verify "$f" "$ARGOCD_SHA256"
  install_bin "$f" argocd
}

install_gh() {
  already gh "gh version $GH_VERSION" gh --version && return 0
  # Checksums: .../releases/download/v<v>/gh_<v>_checksums.txt
  local f="$TMP/gh.tar.gz"
  download "https://github.com/cli/cli/releases/download/v${GH_VERSION}/gh_${GH_VERSION}_linux_amd64.tar.gz" "$f"
  verify "$f" "$GH_SHA256"
  mkdir -p "$TMP/gh"
  tar -xzf "$f" -C "$TMP/gh" "gh_${GH_VERSION}_linux_amd64/bin/gh"
  install_bin "$TMP/gh/gh_${GH_VERSION}_linux_amd64/bin/gh" gh
}

install_yq() {
  already yq "v$YQ_VERSION" yq --version && return 0
  # Checksums: .../releases/download/v<v>/checksums-bsd (the "SHA256 (yq_linux_amd64)" line)
  local f="$TMP/yq"
  download "https://github.com/mikefarah/yq/releases/download/v${YQ_VERSION}/yq_linux_amd64" "$f"
  verify "$f" "$YQ_SHA256"
  install_bin "$f" yq
}

install_pre_commit() {
  already pre-commit "pre-commit $PRE_COMMIT_VERSION" pre-commit --version && return 0
  local out
  if ! out="$(PIPX_BIN_DIR="$BIN_DIR" pipx install --force "pre-commit==${PRE_COMMIT_VERSION}" 2>&1)"; then
    printf '%s\n' "$out" >&2
    die "pipx could not install pre-commit (output above)"
  fi
  ok "installed $BIN_DIR/pre-commit (via pipx)"
}

install_trivy() {
  already trivy "Version: $TRIVY_VERSION" trivy --version && return 0
  # Checksums: .../releases/download/v<v>/trivy_<v>_checksums.txt
  # Reminder of why we pin hashes: in March 2026 attackers published a
  # malicious Trivy release (v0.69.4) and re-pointed the trivy-action tags.
  # A pinned hash for a known-good release can't be swapped out like that.
  local f="$TMP/trivy.tar.gz"
  download "https://github.com/aquasecurity/trivy/releases/download/v${TRIVY_VERSION}/trivy_${TRIVY_VERSION}_Linux-64bit.tar.gz" "$f"
  verify "$f" "$TRIVY_SHA256"
  mkdir -p "$TMP/trivy"
  tar -xzf "$f" -C "$TMP/trivy" trivy
  install_bin "$TMP/trivy/trivy" trivy
}

install_cosign() {
  already cosign "v$COSIGN_VERSION" cosign version && return 0
  # Checksums: .../releases/download/v<v>/cosign_checksums.txt
  local f="$TMP/cosign"
  download "https://github.com/sigstore/cosign/releases/download/v${COSIGN_VERSION}/cosign-linux-amd64" "$f"
  verify "$f" "$COSIGN_SHA256"
  install_bin "$f" cosign
}

install_go() {
  already go "go$GO_VERSION " go version && return 0
  # Checksums: https://go.dev/dl/?mode=json ("sha256" of the linux-amd64 archive)
  local f="$TMP/go.tar.gz"
  download "https://go.dev/dl/go${GO_VERSION}.linux-amd64.tar.gz" "$f"
  verify "$f" "$GO_SHA256"
  tar -xzf "$f" -C "$TMP"
  # Replace any older Go completely: mixing two versions' files breaks the toolchain.
  rm -rf "${GO_INSTALL_DIR:?}"
  mkdir -p "$(dirname "$GO_INSTALL_DIR")"
  mv "$TMP/go" "$GO_INSTALL_DIR"
  ln -sf "$GO_INSTALL_DIR/bin/go" "$BIN_DIR/go"
  ln -sf "$GO_INSTALL_DIR/bin/gofmt" "$BIN_DIR/gofmt"
  ok "installed $BIN_DIR/go (files in $GO_INSTALL_DIR)"
}

install_node() {
  already node "v$NODE_VERSION" node --version && return 0
  # Checksums: https://nodejs.org/dist/v<v>/SHASUMS256.txt.asc, GPG-signed by a
  # Node releaser. The hash above was recorded after verifying that signature
  # against the keys in github.com/nodejs/release-keys (26.13.1 was signed by
  # 5BE8 A3F6 C8A5 C01D 106C 0AD8 20B1 A390 B168 D356). Do the same when upgrading.
  local f="$TMP/node.tar.gz"
  download "https://nodejs.org/dist/v${NODE_VERSION}/node-v${NODE_VERSION}-linux-x64.tar.gz" "$f"
  verify "$f" "$NODE_SHA256"
  tar -xzf "$f" -C "$TMP"
  # Replace any older Node completely, like Go: never mix two versions' files.
  rm -rf "${NODE_INSTALL_DIR:?}"
  mkdir -p "$(dirname "$NODE_INSTALL_DIR")"
  mv "$TMP/node-v${NODE_VERSION}-linux-x64" "$NODE_INSTALL_DIR"
  local b
  for b in node npm npx; do ln -sf "$NODE_INSTALL_DIR/bin/$b" "$BIN_DIR/$b"; done
  ok "installed $BIN_DIR/node, npm, npx (files in $NODE_INSTALL_DIR)"
}

install_uv() {
  already uv "uv $UV_VERSION" uv --version && return 0
  # Checksums: .../releases/download/<v>/uv-x86_64-unknown-linux-gnu.tar.gz.sha256,
  # cross-checked against the "digest" GitHub recorded for the upload.
  local f="$TMP/uv.tar.gz"
  download "https://github.com/astral-sh/uv/releases/download/${UV_VERSION}/uv-x86_64-unknown-linux-gnu.tar.gz" "$f"
  verify "$f" "$UV_SHA256"
  tar -xzf "$f" -C "$TMP"
  install_bin "$TMP/uv-x86_64-unknown-linux-gnu/uv" uv
  install_bin "$TMP/uv-x86_64-unknown-linux-gnu/uvx" uvx
}

install_hadolint() {
  already hadolint "$HADOLINT_VERSION" hadolint --version && return 0
  # hadolint publishes no checksum file. The hash above is the SHA-256 that
  # GitHub recorded when the file was uploaded (the "digest" field in the
  # releases API), cross-checked against a fresh download.
  local f="$TMP/hadolint"
  download "https://github.com/hadolint/hadolint/releases/download/v${HADOLINT_VERSION}/hadolint-linux-x86_64" "$f"
  verify "$f" "$HADOLINT_SHA256"
  install_bin "$f" hadolint
}

install_squawk() {
  already squawk "$SQUAWK_VERSION" squawk --version && return 0
  # squawk publishes no checksum file. The hash above is the SHA-256 GitHub
  # recorded when the file was uploaded (the "digest" field in the releases API).
  local f="$TMP/squawk"
  download "https://github.com/sbdchd/squawk/releases/download/v${SQUAWK_VERSION}/squawk-linux-x64" "$f"
  verify "$f" "$SQUAWK_SHA256"
  install_bin "$f" squawk
}

# ---------------------------------------------------------------------------
# Main
# ---------------------------------------------------------------------------
print_versions() {
  printf '%-12s %s\n' \
    aws "$AWS_VERSION"           terraform "$TERRAFORM_VERSION" \
    kubectl "$KUBECTL_VERSION"   helm "$HELM_VERSION" \
    kind "$KIND_VERSION"         argocd "$ARGOCD_VERSION" \
    gh "$GH_VERSION"             yq "$YQ_VERSION" \
    pre-commit "$PRE_COMMIT_VERSION" \
    trivy "$TRIVY_VERSION"       cosign "$COSIGN_VERSION" \
    go "$GO_VERSION"             node "$NODE_VERSION" \
    uv "$UV_VERSION"             hadolint "$HADOLINT_VERSION" \
    squawk "$SQUAWK_VERSION"
}

check_prerequisites() {
  log "Checking prerequisites"
  [[ "$(uname -s)" == "Linux" && "$(uname -m)" == "x86_64" ]] \
    || die "this script supports Linux x86_64 only (found $(uname -s) $(uname -m))"
  local c needed=(curl unzip tar sha256sum install git docker)
  # pipx is only needed for pre-commit (CI installs single tools without it).
  [[ " $* " == *" pre-commit "* ]] && needed+=(pipx)
  for c in "${needed[@]}"; do
    command -v "$c" >/dev/null 2>&1 || die "missing prerequisite: $c"
  done
  ok "${needed[*]} present"
  if docker info >/dev/null 2>&1; then
    ok "docker works without sudo"
  else
    warn "docker isn't reachable as $(id -un). Is the daemon running and are you in the 'docker' group?"
  fi
  docker compose version >/dev/null 2>&1 && ok "docker compose plugin present" \
    || warn "docker compose plugin not found (needed in Phase 1)"
}

main() {
  local tools=() t
  case "${1:-}" in
    -h|--help) sed -n '2,25p' "$0" | sed 's/^# \{0,1\}//'; exit 0 ;;
    --list)    print_versions; exit 0 ;;
  esac
  if (( $# )); then tools=("$@"); else tools=("${ALL_TOOLS[@]}"); fi
  for t in "${tools[@]}"; do
    [[ " ${ALL_TOOLS[*]} " == *" $t "* ]] || die "unknown tool '$t'. Choose from: ${ALL_TOOLS[*]}"
  done

  check_prerequisites "${tools[@]}"
  mkdir -p "$BIN_DIR"
  TMP="$(mktemp -d)"
  trap 'rm -rf "$TMP"' EXIT

  for t in "${tools[@]}"; do
    log "$t"
    "install_${t//-/_}"
  done

  log "Done. Installed into $BIN_DIR"
  case ":$PATH:" in
    *":$BIN_DIR:"*) ok "$BIN_DIR is on your PATH" ;;
    *) warn "$BIN_DIR is NOT on your PATH. Add this line to ~/.bashrc and open a new terminal:"
       printf '         export PATH="%s:$PATH"\n' "$BIN_DIR" ;;
  esac
}

main "$@"
