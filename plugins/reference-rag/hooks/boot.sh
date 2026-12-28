#!/bin/bash
# reference-rag bridge bootstrapper (shared runtime lives in plugins/_runtime/lib).
set -eu

SELF_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
PLUGIN_DIR="$(cd "$SELF_DIR/.." && pwd)"

BOOT_LIB="${LWT_RUNTIME_LIB:-/opt/lwt/lib}"
if [ ! -f "$BOOT_LIB/boot.sh" ]; then
  BOOT_LIB="$(cd "$SELF_DIR/../../_runtime/lib" && pwd)"
fi

export LWT_BOOT_PLUGIN_DIR="$PLUGIN_DIR"
export LWT_BOOT_NAME="reference-rag"
export LWT_BOOT_DEFAULT_PORT=18126
export LWT_BOOT_NODE_VERSION="${REFERENCERAG_NODE_VERSION:-24.24.0}"
export LWT_BOOT_ENTRY="lib/bridge.js"
export LWT_BOOT_VOLUME_ENV="REFERENCERAG_VOLUME_DIR"
export LWT_BOOT_PLUGIN_DIR_ENV="REFERENCERAG_PLUGIN_DIR"
export LWT_BOOT_NODE_ENV="REFERENCERAG_NODE_VERSION"
export LWT_BOOT_MKDIRS="data models logs sources tmp versions"

exec /bin/bash "$BOOT_LIB/boot.sh"
