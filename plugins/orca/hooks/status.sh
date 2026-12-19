#!/bin/bash
# Diagnostic action for the plugin card ("运行时诊断").
#
# Prints one JSON object so the platform can surface it verbatim. Read-only.

set -eu

SELF_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
PLUGIN_DIR="$(cd "$SELF_DIR/.." && pwd)"
VOLUME="${LWT_VOLUME_DIR:-${ORCA_VOLUME_DIR:-$PLUGIN_DIR/storage}}"
CURRENT="$VOLUME/runtime/current"

# Platform ExecuteAction may omit PORT; fall back to plugin.json port or 18105.
PLUGIN_PORT="${PORT:-0}"
if [ -z "$PLUGIN_PORT" ] || [ "$PLUGIN_PORT" = "0" ]; then
  if [ -f "$PLUGIN_DIR/plugin.json" ]; then
    parsed="$(sed -n 's/.*"port": *\([0-9][0-9]*\).*/\1/p' "$PLUGIN_DIR/plugin.json" | head -n1)"
    PLUGIN_PORT="${parsed:-18105}"
  else
    PLUGIN_PORT="18105"
  fi
fi

SERVE_PORT="${ORCA_SERVE_PORT:-18106}"
if [ -f "$VOLUME/config.json" ]; then
  parsed_serve="$(sed -n 's/.*"servePort": *\([0-9][0-9]*\).*/\1/p' "$VOLUME/config.json" | head -n1)"
  [ -n "$parsed_serve" ] && SERVE_PORT="$parsed_serve"
fi

emit() { printf '%s' "$1"; }

orca_version="missing"
if [ -f "$CURRENT/VERSION" ]; then
  orca_version="$(head -n1 "$CURRENT/VERSION" | tr -d '\r\n')"
fi

web_ready="false"
if [ -f "$CURRENT/web-client/web-index.html" ]; then
  web_ready="true"
fi

libc="unknown"
if ldd --version 2>&1 | grep -qi "glibc\|gnu libc"; then
  libc="glibc"
elif ldd --version 2>&1 | grep -qi "musl"; then
  libc="musl"
fi

bridge_ok="false"
if [ "$PLUGIN_PORT" -gt 0 ] && command -v curl >/dev/null 2>&1; then
  if curl -fsS -m 3 "http://127.0.0.1:${PLUGIN_PORT}/health" >/dev/null 2>&1; then
    bridge_ok="true"
  fi
fi

orcad_ok="false"
if [ "$SERVE_PORT" -gt 0 ] && command -v curl >/dev/null 2>&1; then
  if curl -fsS -m 3 -o /dev/null "http://127.0.0.1:${SERVE_PORT}/web-index.html" 2>/dev/null; then
    orcad_ok="true"
  fi
fi

cli_shim="missing"
[ -x /usr/local/sbin/orca-ide ] && cli_shim="ok"

size_kb="0"
if [ -d "$VOLUME/runtime" ]; then
  size_kb="$(du -sk "$VOLUME/runtime" 2>/dev/null | awk '{print $1}' || echo 0)"
fi

emit "{\"message\":\"orca=${orca_version} libc=${libc} webClient=${web_ready} bridgeHealthy=${bridge_ok} orcadHealthy=${orcad_ok} cliShim=${cli_shim} runtimeMb=$((size_kb / 1024))\"}"
