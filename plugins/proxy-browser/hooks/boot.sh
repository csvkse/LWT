#!/bin/bash
# Proxy Browser bridge bootstrapper.
#
# Runtime resolution lives in the shared bootstrapper; this file only declares
# what is specific to Proxy Browser. See plugins/_runtime/lib/boot.sh.

set -eu

SELF_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
PLUGIN_DIR="$(cd "$SELF_DIR/.." && pwd)"

BOOT_LIB="${LWT_RUNTIME_LIB:-/opt/lwt/lib}"
if [ ! -f "$BOOT_LIB/boot.sh" ]; then
  BOOT_LIB="$(cd "$SELF_DIR/../../_runtime/lib" && pwd)"
fi

export LWT_BOOT_PLUGIN_DIR="$PLUGIN_DIR"
export LWT_BOOT_NAME="proxy-browser"
export LWT_BOOT_DEFAULT_PORT=18098
export LWT_BOOT_NODE_VERSION="${PROXY_BROWSER_NODE_VERSION:-22.24.0}"
export LWT_BOOT_ENTRY="lib/bridge.js"
export LWT_BOOT_VOLUME_ENV="PROXY_BROWSER_VOLUME_DIR"
export LWT_BOOT_PLUGIN_DIR_ENV="PROXY_BROWSER_PLUGIN_DIR"
export LWT_BOOT_NODE_ENV="PROXY_BROWSER_NODE_VERSION"
export LWT_BOOT_MKDIRS="run data storage"

exec /bin/bash "$BOOT_LIB/boot.sh"
