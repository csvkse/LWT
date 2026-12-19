#!/bin/bash
set -euo pipefail

: "${DISPLAY:=:99}"
: "${SCREEN_GEOMETRY:=1440x900x24}"
: "${VNC_PORT:=5900}"
: "${NOVNC_PORT:=18094}"
: "${CDP_PORT:=18095}"
: "${TZ:=Asia/Shanghai}"
: "${LANG:=zh_CN.UTF-8}"
: "${CHROME_SESSION_PERSISTENCE:=persistent}"
: "${CHROME_PROFILE_SUBDIR:=}"
: "${CHROME_ANTI_AUTOMATION:=1}"
: "${CHROME_BLOCK_WEBRTC_LEAK:=1}"
# Fall back to C.UTF-8 when the requested locale is not generated in the image
# to avoid repeated C-library warnings from Chromium/X11.
if command -v locale >/dev/null 2>&1; then
  if ! locale -a 2>/dev/null | tr -d '-' | tr '[:upper:]' '[:lower:]' | grep -qx "$(printf '%s' "$LANG" | tr -d '-' | tr '[:upper:]' '[:lower:]')"; then
    LANG="C.UTF-8"
  fi
fi
export TZ LANG

PROFILE_BASE_DIR="${CHROME_USER_DATA_DIR:-/data/agent-profile}"
EPHEMERAL_PROFILE_DIR="/tmp/lwt-ephemeral-profile"
EPHEMERAL_ACTIVE=0

if [ "$CHROME_SESSION_PERSISTENCE" = "ephemeral" ]; then
  CHROME_USER_DATA_DIR="$EPHEMERAL_PROFILE_DIR"
  EPHEMERAL_ACTIVE=1
  rm -rf "$CHROME_USER_DATA_DIR"
  mkdir -p "$CHROME_USER_DATA_DIR"
else
  CHROME_USER_DATA_DIR="$PROFILE_BASE_DIR"
  if [ -n "$CHROME_PROFILE_SUBDIR" ] \
    && [[ "$CHROME_PROFILE_SUBDIR" =~ ^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$ ]] \
    && [[ "$CHROME_PROFILE_SUBDIR" != *..* ]]; then
    CHROME_USER_DATA_DIR="${PROFILE_BASE_DIR}/profiles/${CHROME_PROFILE_SUBDIR}"
  fi
  mkdir -p "$CHROME_USER_DATA_DIR"
fi

rm -f "/tmp/.X${DISPLAY#:}-lock" 2>/dev/null || true

log() { echo "[remote-browser-sidecar] $*"; }

# Remove Chromium Singleton* locks left behind by crashed or recreated containers
# (whose hostname/PID no longer match this container) so Chromium never stalls on
# the xmessage "profile appears to be in use" dialog with CDP closed.
clean_stale_singleton_locks() {
  local dir="$1"
  local lock="$dir/SingletonLock"
  local my_host
  my_host="$(hostname 2>/dev/null || true)"
  if [ -L "$lock" ]; then
    local target lock_host lock_pid
    target="$(readlink "$lock" 2>/dev/null || true)"
    lock_host="${target%-*}"
    lock_pid="${target##*-}"
    if [ -z "$target" ] \
      || { [ -n "$my_host" ] && [ "$lock_host" != "$my_host" ]; } \
      || ! [[ "$lock_pid" =~ ^[0-9]+$ ]] \
      || ! kill -0 "$lock_pid" 2>/dev/null; then
      log "clearing stale Chromium SingletonLock (${target:-broken}) in ${dir}"
      rm -f "$dir/SingletonLock" "$dir/SingletonSocket" "$dir/SingletonCookie" 2>/dev/null || true
    fi
  elif [ -e "$lock" ] || [ -L "$dir/SingletonSocket" ] || [ -L "$dir/SingletonCookie" ]; then
    rm -f "$dir/SingletonLock" "$dir/SingletonSocket" "$dir/SingletonCookie" 2>/dev/null || true
  fi
}

cleanup() {
  for pid in "${CHROMIUM_PID:-}" "${WEBSOCKIFY_PID:-}" "${X11VNC_PID:-}" "${XVFB_PID:-}"; do
    [ -n "$pid" ] && kill "$pid" 2>/dev/null || true
  done
  rm -f "$CHROME_USER_DATA_DIR/SingletonLock" "$CHROME_USER_DATA_DIR/SingletonSocket" "$CHROME_USER_DATA_DIR/SingletonCookie" 2>/dev/null || true
  if [ "$EPHEMERAL_ACTIVE" = "1" ]; then
    rm -rf "$EPHEMERAL_PROFILE_DIR" 2>/dev/null || true
  fi
}
trap cleanup EXIT INT TERM

# 1. Virtual display. Local unix socket only (no TCP).
Xvfb "$DISPLAY" -screen 0 "$SCREEN_GEOMETRY" -nolisten tcp &
XVFB_PID=$!
export DISPLAY

for _ in $(seq 1 50); do
  [ -S "/tmp/.X11-unix/X${DISPLAY#:}" ] && break
  sleep 0.2
done
log "Xvfb ready on ${DISPLAY}"

# 2. VNC server. Explicitly bound to loopback, never the wildcard address.
x11vnc -display "$DISPLAY" -localhost -listen 127.0.0.1 -rfbport "$VNC_PORT" -forever -shared -nopw -quiet &
X11VNC_PID=$!
log "x11vnc listening on 127.0.0.1:${VNC_PORT}"

# 3. noVNC web + WebSocket bridge. Loopback only.
websockify --web=/usr/share/novnc "127.0.0.1:${NOVNC_PORT}" "127.0.0.1:${VNC_PORT}" &
WEBSOCKIFY_PID=$!
log "noVNC on http://127.0.0.1:${NOVNC_PORT}/vnc.html (websockify -> 127.0.0.1:${VNC_PORT})"

# 4. Chromium with remote debugging pinned to loopback.
BROWSER_BIN=""
for candidate in "${CHROMIUM_BIN:-}" chromium chromium-browser google-chrome stable; do
  [ -n "$candidate" ] || continue
  if command -v "$candidate" >/dev/null 2>&1; then
    BROWSER_BIN="$candidate"
    break
  fi
done

if [ -z "$BROWSER_BIN" ]; then
  log "no chromium binary found; install one or set CHROMIUM_BIN"
  exit 1
fi

SCREEN_W="${SCREEN_GEOMETRY%%x*}"
SCREEN_REST="${SCREEN_GEOMETRY#*x}"
SCREEN_H="${SCREEN_REST%%x*}"
: "${SCREEN_W:=1440}"
: "${SCREEN_H:=900}"

CHROME_FLAGS=()
if [ "$CHROME_ANTI_AUTOMATION" = "1" ]; then
  CHROME_FLAGS+=(--disable-blink-features=AutomationControlled)
fi
if [ "$CHROME_BLOCK_WEBRTC_LEAK" = "1" ]; then
  CHROME_FLAGS+=(--force-webrtc-ip-handling-policy=disable_non_proxied_udp)
fi

clean_stale_singleton_locks "$CHROME_USER_DATA_DIR"

"$BROWSER_BIN" \
  --user-data-dir="$CHROME_USER_DATA_DIR" \
  --password-store=basic \
  --remote-debugging-address=127.0.0.1 \
  --remote-debugging-port="$CDP_PORT" \
  --window-position=0,0 \
  --window-size="${SCREEN_W},${SCREEN_H}" \
  --start-maximized \
  --no-first-run \
  --no-default-browser-check \
  --disable-session-crashed-bubble \
  --hide-crash-restore-bubble \
  --no-sandbox \
  --disable-gpu \
  --disable-dev-shm-usage \
  "${CHROME_FLAGS[@]}" \
  about:blank &
CHROMIUM_PID=$!
log "chromium CDP on http://127.0.0.1:${CDP_PORT} (${BROWSER_BIN})"

wait "$CHROMIUM_PID"
