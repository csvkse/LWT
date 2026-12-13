#!/bin/bash
# dsh bridge bootstrapper.
#
# All runtime resolution lives in the shared bootstrapper; this file only names
# what is specific to DeepSeek Harness. See plugins/_runtime/lib/boot.sh.

set -eu

SELF_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
PLUGIN_DIR="$(cd "$SELF_DIR/.." && pwd)"

BOOT_LIB="${LWT_RUNTIME_LIB:-/opt/lwt/lib}"
if [ ! -f "$BOOT_LIB/boot.sh" ]; then
  BOOT_LIB="$(cd "$SELF_DIR/../../_runtime/lib" && pwd)"
fi

export LWT_BOOT_PLUGIN_DIR="$PLUGIN_DIR"
export LWT_BOOT_NAME="dsh"
export LWT_BOOT_DEFAULT_PORT=18081
export LWT_BOOT_NODE_VERSION="${DSH_NODE_VERSION:-24.24.0}"
export LWT_BOOT_ENTRY="lib/bridge.js"
export LWT_BOOT_VOLUME_ENV="DSH_VOLUME_DIR"
export LWT_BOOT_PLUGIN_DIR_ENV="DSH_PLUGIN_DIR"
export LWT_BOOT_NODE_ENV="DSH_NODE_VERSION"
export LWT_BOOT_MKDIRS="home workspaces"

exec /bin/bash "$BOOT_LIB/boot.sh"
