#!/bin/bash
# Diagnostic action for the plugin card ("运行时诊断").
#
# Prints one JSON object so the platform can surface it verbatim. Read-only:
# it never installs, starts or stops anything.

set -eu

SELF_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
PLUGIN_DIR="$(cd "$SELF_DIR/.." && pwd)"
PLUGIN_PORT="${PORT:-0}"
if [ -z "$PLUGIN_PORT" ] || [ "$PLUGIN_PORT" = "0" ]; then
  if [ -f "$PLUGIN_DIR/plugin.json" ]; then
    PLUGIN_PORT="$(sed -n 's/.*"port": *\([0-9][0-9]*\).*/\1/p' "$PLUGIN_DIR/plugin.json" | head -n1)"
  fi
  PLUGIN_PORT="${PLUGIN_PORT:-18083}"
fi
VOLUME="${LWT_VOLUME_DIR:-$PLUGIN_DIR/storage}"
NODE_BIN="$VOLUME/runtime/node/bin/node"
CURRENT="$VOLUME/runtime/current"

node_version=""
if [ -x "$NODE_BIN" ]; then
  node_version="$("$NODE_BIN" --version 2>/dev/null || echo unknown)"
elif command -v node >/dev/null 2>&1; then
  node_version="$(node --version 2>/dev/null || echo unknown)"
fi

coderaft_version=""
if [ -f "$CURRENT/node_modules/coderaft/package.json" ]; then
  coderaft_version="$(sed -n 's/.*"version": *"\([^"]*\)".*/\1/p' "$CURRENT/node_modules/coderaft/package.json" | head -n1)"
fi

bridge_ok="false"
if [ "$PLUGIN_PORT" -gt 0 ] && command -v wget >/dev/null 2>&1; then
  if wget -q -T 3 -O /dev/null "http://127.0.0.1:${PLUGIN_PORT}/health" 2>/dev/null; then
    bridge_ok="true"
  fi
fi

size_kb="0"
if [ -d "$VOLUME/runtime" ]; then
  size_kb="$(du -sk "$VOLUME/runtime" 2>/dev/null | awk '{print $1}' || echo 0)"
fi

printf '%s' "{\"message\":\"node=${node_version:-missing} coderaft=${coderaft_version:-missing} bridgeHealthy=${bridge_ok} runtimeMb=$((size_kb / 1024))\"}"
