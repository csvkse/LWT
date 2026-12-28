#!/usr/bin/env bash
# One-command build, install, and start MobileTool remote.transcode (port 18121) on S8.
set -euo pipefail

MOBILETOOL_DIR="${MOBILETOOL_DIR:-/data/lwt/works/csharp/Android/MobileTool}"
ADB_SERIAL="${ADB_SERIAL:-10.126.1.22:5555}"
S8_HOST="${S8_HOST:-10.126.1.22}"
S8_PORT="${S8_PORT:-18121}"
SKIP_TESTS="${SKIP_TESTS:-0}"
SKIP_BUILD="${SKIP_BUILD:-0}"

cd "$MOBILETOOL_DIR"
eval "$(sed -n '/^set -euo/,/^dotnet workload/p' AGENTS.md | sed '/^dotnet workload/d')"

if [[ "$SKIP_TESTS" != "1" ]]; then
  echo "[1/4] Running MobileTool RemoteTranscodeTests..."
  dotnet test tests/MobileTool.Tests --no-restore --filter FullyQualifiedName~RemoteTranscodeTests -v minimal
fi

if [[ "$SKIP_BUILD" != "1" ]]; then
  echo "[2/4] Building Android arm64 APK..."
  dotnet build src/MobileTool.Host.Android/MobileTool.Host.Android.csproj -c Debug -f net11.0-android37.0 -r android-arm64 --no-restore
fi

echo "[3/4] Installing APK on $ADB_SERIAL..."
adb -s "$ADB_SERIAL" install --no-incremental -r \
  src/MobileTool.Host.Android/bin/Debug/net11.0-android37.0/android-arm64/com.csvkse.mobiletool-Signed.apk
adb -s "$ADB_SERIAL" shell am start -n com.csvkse.mobiletool/crc64d5d1e21be717edeb.MainActivity >/dev/null 2>&1
sleep 4

echo "[4/4] Starting remote.transcode on port $S8_PORT..."
adb -s "$ADB_SERIAL" shell input keyevent KEYCODE_WAKEUP
sleep 1
adb -s "$ADB_SERIAL" shell input tap 75 556
sleep 1
adb -s "$ADB_SERIAL" shell input tap 1616 468
sleep 1
adb -s "$ADB_SERIAL" shell input tap 800 432
sleep 1
adb -s "$ADB_SERIAL" shell input tap 960 304
sleep 1
adb -s "$ADB_SERIAL" shell input tap 600 570
sleep 0.3
adb -s "$ADB_SERIAL" shell input keyevent KEYCODE_MOVE_END
for _ in $(seq 1 10); do adb -s "$ADB_SERIAL" shell input keyevent KEYCODE_DEL; done
adb -s "$ADB_SERIAL" shell "input text '{\\\"port\\\":${S8_PORT}}'"
sleep 0.5
adb -s "$ADB_SERIAL" shell input tap 1760 432
sleep 2

curl -fsS --max-time 5 "http://${S8_HOST}:${S8_PORT}/health"
echo ""
echo "S8 remote.transcode is ready on http://${S8_HOST}:${S8_PORT}"
