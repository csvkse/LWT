#!/bin/bash
# Web VS Code bridge bootstrapper.
#
# Resolve a Node.js runtime and exec the bridge. The bridge owns every long
# operation (npm install, process supervision), so this script stays within the
# platform's startup budget.
#
# Resolution order:
#   1. managed Node.js in the plugin data volume (runtime/node)
#   2. system Node.js on PATH (both shipped images provide Node 24)
#   3. download a managed Node.js runtime (bounded, single tarball)
#
# Contract:
#   - Writes only inside LWT_VOLUME_DIR.
#   - Exits non-zero with actionable output when no runtime can be obtained.

set -eu

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
PLUGIN_DIR="$(cd "$SCRIPT_DIR/.." && pwd)"

VOLUME_DIR="${LWT_VOLUME_DIR:-$PLUGIN_DIR/storage}"
PORT="${PORT:-18083}"
NODE_VERSION="${WEBVSCODE_NODE_VERSION:-24.24.0}"

mkdir -p "$VOLUME_DIR" "$VOLUME_DIR/runtime" "$VOLUME_DIR/workspaces"

log() { echo "[web-vscode] $*"; }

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

  # npm mirrors first (reachable from the deployment host), then the official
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

export WEBVSCODE_VOLUME_DIR="$VOLUME_DIR"
export WEBVSCODE_PLUGIN_DIR="$PLUGIN_DIR"
export WEBVSCODE_NODE_VERSION="$NODE_VERSION"
export PORT

exec "$NODE_BIN" "$PLUGIN_DIR/lib/bridge.js"
