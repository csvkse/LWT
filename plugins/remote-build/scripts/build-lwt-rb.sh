#!/bin/sh
set -eu
ROOT=$(cd "$(dirname "$0")/.." && pwd)
OUT="$ROOT/dist/lwt-rb"
mkdir -p "$OUT"
cd "$ROOT"

for spec in "linux amd64 " "linux arm64 " "darwin arm64 " "windows amd64 .exe"; do
  set -- $spec
  GOOS=$1; GOARCH=$2; EXT=${3:-}
  TARGET="$OUT/lwt-rb-${GOOS}-${GOARCH}${EXT}"
  echo "Building $TARGET ..."
  CGO_ENABLED=0 GOOS="$GOOS" GOARCH="$GOARCH" go build -ldflags "-s -w" -o "$TARGET" ./cmd/lwt-rb
done
echo "Done: $OUT"
