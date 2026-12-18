#!/bin/sh
# Shared LWT plugin bridge bootstrapper.
#
# Resolves a Node.js runtime and execs the bridge. The bridge owns every long
# operation (npm install, process supervision), so this script must finish well
# inside the platform's 15 second readiness budget.
#
# Resolution order:
#   1. managed Node.js in the plugin data volume (runtime/node)
#   2. system Node.js on PATH
#   3. download a managed Node.js runtime (bounded, single tarball)
#
# Callers set these before exec'ing this file:
#   LWT_BOOT_NAME            log prefix and default volume label
#   LWT_BOOT_DEFAULT_PORT    fallback when the platform does not inject PORT
#   LWT_BOOT_NODE_VERSION    version to download in step 3
#   LWT_BOOT_ENTRY           bridge entry, relative to the plugin dir (lib/bridge.js)
#   LWT_BOOT_VOLUME_ENV      env var the bridge reads for the volume dir
#   LWT_BOOT_PLUGIN_DIR_ENV  env var the bridge reads for the plugin code dir
#   LWT_BOOT_NODE_ENV        env var the bridge reads for the pinned Node version
#   LWT_BOOT_MKDIRS          extra volume subdirectories to create (space separated)
#
# Exit code 78 means "no runtime available": the platform surfaces the message
# and the operator can provision one from the plugin console.

set -eu

: "${LWT_BOOT_NAME:?LWT_BOOT_NAME is required}"
: "${LWT_BOOT_DEFAULT_PORT:?LWT_BOOT_DEFAULT_PORT is required}"
: "${LWT_BOOT_NODE_VERSION:?LWT_BOOT_NODE_VERSION is required}"
# The plugin directory must come from the caller: this script lives in the
# shared library (/opt/lwt/lib), so its own location says nothing about which
# plugin is booting.
: "${LWT_BOOT_PLUGIN_DIR:?LWT_BOOT_PLUGIN_DIR is required}"
LWT_BOOT_ENTRY="${LWT_BOOT_ENTRY:-lib/bridge.js}"
LWT_BOOT_VOLUME_ENV="${LWT_BOOT_VOLUME_ENV:-LWT_BOOT_VOLUME_DIR}"
LWT_BOOT_PLUGIN_DIR_ENV="${LWT_BOOT_PLUGIN_DIR_ENV:-LWT_BOOT_PLUGIN_DIR}"
LWT_BOOT_NODE_ENV="${LWT_BOOT_NODE_ENV:-LWT_BOOT_NODE_VERSION_PIN}"

PLUGIN_DIR="$(cd "$LWT_BOOT_PLUGIN_DIR" && pwd)"

# LWT injects these; fall back so the script can be run by hand during development.
VOLUME_DIR="${LWT_VOLUME_DIR:-$PLUGIN_DIR/storage}"
PORT="${PORT:-$LWT_BOOT_DEFAULT_PORT}"
NODE_VERSION="$LWT_BOOT_NODE_VERSION"

mkdir -p "$VOLUME_DIR" "$VOLUME_DIR/runtime"
for sub in $LWT_BOOT_MKDIRS; do
  mkdir -p "$VOLUME_DIR/$sub"
done
mkdir -p "$PLUGIN_DIR/run"

log() { echo "[$LWT_BOOT_NAME] $*"; }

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

  # glibc hosts (Debian) need the standard build; musl (Alpine) needs the unofficial musl build.
  local libc_suffix="-musl"
  if ! ls /lib/ld-musl-* >/dev/null 2>&1; then libc_suffix=""; fi

  node_root="$VOLUME_DIR/runtime/node"
  if [ -x "$node_root/bin/node" ] && "$node_root/bin/node" --version >/dev/null 2>&1; then
    return 0
  fi

  tmp="$VOLUME_DIR/runtime/.node-download.$$"
  rm -rf "$tmp"
  mkdir -p "$tmp"

  # npmmirror first (reachable from the deployment host), then the official
  # unofficial-builds origin as a fallback.
  for url in \
    "https://registry.npmmirror.com/-/binary/node/v${NODE_VERSION}/node-v${NODE_VERSION}-linux-${arch}${libc_suffix}.tar.gz" \
    "https://nodejs.org/dist/v${NODE_VERSION}/node-v${NODE_VERSION}-linux-${arch}.tar.gz" \
    "https://unofficial-builds.nodejs.org/download/release/v${NODE_VERSION}/node-v${NODE_VERSION}-linux-${arch}${libc_suffix}.tar.gz"
  do
    archive="$tmp/node.tar.gz"
    rm -f "$archive"
    log "downloading Node.js v${NODE_VERSION} (${arch}${libc_suffix}) from ${url}"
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
if [ -x "$VOLUME_DIR/runtime/node/bin/node" ] && "$VOLUME_DIR/runtime/node/bin/node" --version >/dev/null 2>&1; then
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
for f in "$PLUGIN_DIR/lib/"*.js "$PLUGIN_DIR"/hooks/*.sh; do
  [ -f "$f" ] || continue
  if grep -q $'\r' "$f" 2>/dev/null; then
    sed -i 's/\r$//' "$f"
  fi
done

export "$LWT_BOOT_VOLUME_ENV=$VOLUME_DIR"
export "$LWT_BOOT_PLUGIN_DIR_ENV=$PLUGIN_DIR"
export "$LWT_BOOT_NODE_ENV=$NODE_VERSION"
export PORT

exec "$NODE_BIN" "$PLUGIN_DIR/$LWT_BOOT_ENTRY"
