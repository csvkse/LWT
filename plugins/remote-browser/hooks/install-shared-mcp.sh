#!/bin/sh
# Explicit provisioning only. Never install from boot or a browser request.
set -eu
umask 077
src=$(CDPATH='' cd -- "$(dirname "$0")/../mcp-runtime" && pwd)
volume=${REMOTE_BROWSER_VOLUME_DIR:-${LWT_VOLUME_DIR:-}}
case "$volume" in /*) ;; *) echo "Set an absolute remote-browser volume directory" >&2; exit 1;; esac
base="$volume/runtime"
mkdir -p "$base"
dest="$base/playwright-mcp"
if [ -e "$dest" ]; then echo "Runtime exists. Stop sharing and archive the existing runtime first." >&2; exit 1; fi
stage=$(mktemp -d "$base/.playwright-mcp.XXXXXX")
trap 'rm -rf "$stage"' EXIT
cp "$src/package.json" "$src/package-lock.json" "$stage/"
npm ci --prefix "$stage" --omit=dev --ignore-scripts --no-audit --no-fund
(cd "$stage" && node -e "require('@playwright/mcp');require('@modelcontextprotocol/sdk/server/streamableHttp.js')")
mv -T "$stage" "$dest"
