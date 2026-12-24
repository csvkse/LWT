#!/bin/bash
# aitoolcli-web bridge bootstrapper (shared runtime lives in plugins/_runtime/lib).
set -eu

SELF_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
PLUGIN_DIR="$(cd "$SELF_DIR/.." && pwd)"

BOOT_LIB="${LWT_RUNTIME_LIB:-/opt/lwt/lib}"
if [ ! -f "$BOOT_LIB/boot.sh" ]; then
  BOOT_LIB="$(cd "$SELF_DIR/../../_runtime/lib" && pwd)"
fi

export LWT_BOOT_PLUGIN_DIR="$PLUGIN_DIR"
export LWT_BOOT_NAME="aitoolcli-web"
export LWT_BOOT_DEFAULT_PORT=18101
export LWT_BOOT_NODE_VERSION="${AITOOLCLI_WEB_NODE_VERSION:-24.24.0}"
export LWT_BOOT_ENTRY="lib/bridge.js"
export LWT_BOOT_VOLUME_ENV="AITOOLCLI_WEB_VOLUME_DIR"
export LWT_BOOT_PLUGIN_DIR_ENV="AITOOLCLI_WEB_PLUGIN_DIR"
export LWT_BOOT_NODE_ENV="AITOOLCLI_WEB_NODE_VERSION"
export LWT_BOOT_MKDIRS="home"

exec /bin/bash "$BOOT_LIB/boot.sh"
