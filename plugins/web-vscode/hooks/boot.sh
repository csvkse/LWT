#!/bin/bash
# Web VS Code bridge bootstrapper.
#
# All runtime resolution lives in the shared bootstrapper; this file only names
# what is specific to coderaft. See plugins/_runtime/boot.sh for the contract.

set -eu

SELF_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
PLUGIN_DIR="$(cd "$SELF_DIR/.." && pwd)"

BOOT_LIB="${LWT_RUNTIME_LIB:-/opt/lwt/lib}"
if [ ! -f "$BOOT_LIB/boot.sh" ]; then
  BOOT_LIB="$(cd "$SELF_DIR/../../_runtime/lib" && pwd)"
fi

export LWT_BOOT_PLUGIN_DIR="$PLUGIN_DIR"
export LWT_BOOT_NAME="web-vscode"
export LWT_BOOT_DEFAULT_PORT=18083
export LWT_BOOT_NODE_VERSION="${WEBVSCODE_NODE_VERSION:-24.24.0}"
export LWT_BOOT_ENTRY="lib/bridge.js"
export LWT_BOOT_VOLUME_ENV="WEBVSCODE_VOLUME_DIR"
export LWT_BOOT_PLUGIN_DIR_ENV="WEBVSCODE_PLUGIN_DIR"
export LWT_BOOT_NODE_ENV="WEBVSCODE_NODE_VERSION"
export LWT_BOOT_MKDIRS="workspaces"

exec /bin/bash "$BOOT_LIB/boot.sh"
