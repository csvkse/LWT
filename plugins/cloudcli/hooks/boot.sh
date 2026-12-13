#!/bin/bash
# CloudCLI Bridge bootstrapper.
#
# Purpose:
#   Start the bridge with the least possible dependency on the container image.
#   Resolution order:
#     1. managed Node.js in the plugin data volume (runtime/node)
#     2. system Node.js on PATH (development image ships one)
#     3. download the managed Node.js runtime (bounded, single tarball)
#
# Provisioning Node here keeps the bridge alive on a fresh volume; the much
# longer `npm install` of CloudCLI is an asynchronous job served by the bridge
# (POST /install), so the supervisor never waits minutes on a plugin start.
#
# Contract:
#   - Writes only inside LWT_VOLUME_DIR.
#   - Exits non-zero with actionable output when no runtime can be obtained.

set -eu

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
PLUGIN_DIR="$(cd "$SCRIPT_DIR/.." && pwd)"

# LWT injects these; fall back so the script can be run by hand during development.
VOLUME_DIR="${LWT_VOLUME_DIR:-$PLUGIN_DIR/storage}"
PORT="${PORT:-18085}"
NODE_VERSION="${CLOUDCLI_NODE_VERSION:-22.24.0}"

mkdir -p "$VOLUME_DIR" "$VOLUME_DIR/run" "$VOLUME_DIR/runtime" "$VOLUME_DIR/home" "$VOLUME_DIR/workspaces"

log() { echo "[cloudcli] $*"; }

detect_arch() {
  case "$(uname -m)" in
    x86_64|amd64) echo "x64" ;;
    aarch64|arm64) echo "arm64" ;;
    *) echo "" ;;
  esac
}

provision_node() {
  local arch node_root tmp archive url ok=0
  arch="$(detect_arch)"
  if [ -z "$arch" ]; then
    log "unsupported architecture: $(uname -m)"
    return 1
  fi

  node_root="$VOLUME_DIR/runtime/node"
  if [ -x "$node_root/bin/node" ]; then
    return 0
  fi

  tmp="$VOLUME_DIR/runtime/.node-download.$$"
  rm -rf "$tmp"
  mkdir -p "$tmp"

  # npmmirror first (reachable from the deployment host), then the official
  # unofficial-builds origin as a fallback.
  for url in \
    "https://registry.npmmirror.com/-/binary/node/v${NODE_VERSION}/node-v${NODE_VERSION}-linux-${arch}-musl.tar.gz" \
    "https://unofficial-builds.nodejs.org/download/release/v${NODE_VERSION}/node-v${NODE_VERSION}-linux-${arch}-musl.tar.gz"
  do
    archive="$tmp/node.tar.gz"
    rm -f "$archive"
    log "downloading Node.js v${NODE_VERSION} (${arch}, musl) from ${url}"
    if wget -q -T 120 -O "$archive" "$url" && [ -s "$archive" ]; then
      if tar -xzf "$archive" --strip-components=1 -C "$tmp" && [ -x "$tmp/bin/node" ]; then
        rm -f "$archive"
        rm -rf "$node_root"
        mv "$tmp" "$node_root"
        ok=1
        break
      fi
    fi
    rm -rf "$tmp"
    mkdir -p "$tmp"
  done

  rm -rf "$tmp"
  if [ "$ok" -ne 1 ]; then
    log "failed to provision Node.js runtime"
    return 1
  fi
  log "Node.js runtime ready: $("$node_root/bin/node" --version 2>/dev/null || echo unknown)"
}

NODE_BIN=""
if [ -x "$VOLUME_DIR/runtime/node/bin/node" ]; then
  NODE_BIN="$VOLUME_DIR/runtime/node/bin/node"
elif command -v node >/dev/null 2>&1; then
  NODE_BIN="$(command -v node)"
  log "using system Node.js: $NODE_BIN"
else
  if ! provision_node; then
    log "no Node.js available; open the plugin UI and retry the install, or pre-seed \$LWT_VOLUME_DIR/runtime/node" >&2
    exit 78
  fi
  NODE_BIN="$VOLUME_DIR/runtime/node/bin/node"
fi

# Normalize CRLF that may arrive through Windows checkouts or direct pushes.
for f in "$PLUGIN_DIR/lib/"*.js; do
  if grep -q $'\r' "$f" 2>/dev/null; then
    sed -i 's/\r$//' "$f"
  fi
done

export CLOUDCLI_VOLUME_DIR="$VOLUME_DIR"
export CLOUDCLI_PLUGIN_DIR="$PLUGIN_DIR"
export CLOUDCLI_NODE_VERSION="$NODE_VERSION"
export PORT

exec "$NODE_BIN" "$PLUGIN_DIR/lib/bridge.js"
