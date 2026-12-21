#!/bin/sh
# -----------------------------------------------------------------------------
# Unified native Go plugin builder for Dockerfile / Dockerfile.dev / Dockerfile.prodfordev
# Auto-discovers every plugins/<id>/ directory where:
#   - plugin.json declares "runtime": "native" (case-insensitive)
#   - go.mod exists
#   - cmd/<id> (or cmd/<entryPoint>) exists
# Outputs compiled Linux static ELF binaries to:
#   <OUT_DIR>/<id>/<entryPoint>
# -----------------------------------------------------------------------------
set -eu

PLUGINS_ROOT="${1:-plugins}"
OUT_DIR="${2:-/app/publish/native-plugins}"
ARCH="${TARGETARCH:-$(go env GOARCH)}"

case "$ARCH" in
    amd64|x86_64) ARCH="amd64"; EXPECTED_ELF_MACHINE="3e" ;;
    arm64|aarch64) ARCH="arm64"; EXPECTED_ELF_MACHINE="b7" ;;
    *)
        echo "[build-native-plugins] Unsupported target architecture: $ARCH" >&2
        exit 1
        ;;
esac

mkdir -p "$OUT_DIR"
OUT_DIR="$(cd "$OUT_DIR" && pwd)"

is_matching_linux_elf() {
    bin_path="$1"
    [ -f "$bin_path" ] || return 1
    # Check 4-byte ELF magic (\x7fELF) and 2-byte little-endian e_machine at offset 18
    magic="$(od -An -tx1 -N4 "$bin_path" 2>/dev/null | tr -d ' \n')"
    [ "$magic" = "7f454c46" ] || return 1
    machine="$(od -An -tx1 -j18 -N1 "$bin_path" 2>/dev/null | tr -d ' \n')"
    [ "$machine" = "$EXPECTED_ELF_MACHINE" ]
}

built_count=0

for dir in "$PLUGINS_ROOT"/*/; do
    [ -d "$dir" ] || continue
    plugin_id="$(basename "$dir")"
    case "$plugin_id" in
        _*|.*) continue ;;
    esac

    manifest="$dir/plugin.json"
    gomod="$dir/go.mod"
    [ -f "$manifest" ] && [ -f "$gomod" ] || continue

    # Match "runtime": "native" (case-insensitive)
    if ! grep -qiE '"runtime"[[:space:]]*:[[:space:]]*"native"' "$manifest"; then
        continue
    fi

    entry_point="$(sed -nE 's/.*"entryPoint"[[:space:]]*:[[:space:]]*"([^"]+)".*/\1/p' "$manifest" | head -n 1)"
    if [ -z "$entry_point" ]; then
        entry_point="$plugin_id"
    fi
    entry_base="$(basename "$entry_point")"

    cmd_pkg=""
    if [ -d "$dir/cmd/$entry_base" ]; then
        cmd_pkg="./cmd/$entry_base"
    elif [ -d "$dir/cmd/$plugin_id" ]; then
        cmd_pkg="./cmd/$plugin_id"
    else
        echo "[build-native-plugins] Skipping $plugin_id (no cmd/$entry_base or cmd/$plugin_id)"
        continue
    fi

    dest_dir="$OUT_DIR/$plugin_id"
    dest_bin="$dest_dir/$entry_base"
    mkdir -p "$dest_dir"

    has_external_deps=0
    if grep -qE '^[[:space:]]*require([[:space:]]|\()' "$gomod"; then
        has_external_deps=1
    fi

    prebuilt_bin="$dir/$entry_base"
    if [ "$has_external_deps" -eq 1 ] && is_matching_linux_elf "$prebuilt_bin"; then
        echo "[build-native-plugins] [$plugin_id] Reusing matching prebuilt Linux/$ARCH ELF binary"
        cp "$prebuilt_bin" "$dest_bin"
        chmod +x "$dest_bin"
    else
        echo "[build-native-plugins] [$plugin_id] Building from source ($cmd_pkg -> linux/$ARCH)"
        (
            cd "$dir"
            CGO_ENABLED=0 GOOS=linux GOARCH="$ARCH" go build -buildvcs=false -ldflags "-s -w" -o "$dest_bin" "$cmd_pkg"
        )
        chmod +x "$dest_bin"
    fi

    built_count=$((built_count + 1))
done

echo "[build-native-plugins] Completed: $built_count native Go plugin(s) ready for linux/$ARCH in $OUT_DIR"
