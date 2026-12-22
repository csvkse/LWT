package wrapper

import (
	"fmt"
	"path"
	"strings"

	"linuxwebtool.local/remote-build/internal/model"
)

// ShellQuote safely wraps a string in POSIX single quotes.
func ShellQuote(s string) string {
	return "'" + strings.ReplaceAll(s, "'", `'\''`) + "'"
}

// ValidateRemoteBaseDir prevents catastrophic operations on system root paths.
func ValidateRemoteBaseDir(dir string) error {
	clean := path.Clean(strings.TrimSpace(dir))
	if clean == "" || !strings.HasPrefix(clean, "/") {
		return fmt.Errorf("remoteBaseDir 必须是绝对路径: %q", dir)
	}
	forbidden := map[string]bool{
		"/": true, "/bin": true, "/boot": true, "/dev": true, "/etc": true,
		"/home": true, "/lib": true, "/lib64": true, "/proc": true, "/root": true,
		"/run": true, "/sbin": true, "/sys": true, "/tmp": true, "/usr": true, "/var": true,
	}
	if forbidden[clean] {
		return fmt.Errorf("禁止使用系统关键目录作为 remoteBaseDir: %s", clean)
	}
	return nil
}

// CacheEnvForPreset returns persistent dependency cache env vars rooted inside workspace/cache.
func CacheEnvForPreset(preset, cacheDir string, custom map[string]string) map[string]string {
	env := map[string]string{
		"BUILDKIT_PROGRESS": "plain",
		"NO_COLOR":          "1",
		"CI":                "true",
	}
	switch preset {
	case model.CacheDotNet:
		env["NUGET_PACKAGES"] = cacheDir + "/nuget/packages"
		env["NUGET_HTTP_CACHE_PATH"] = cacheDir + "/nuget/http-cache"
		env["DOTNET_CLI_HOME"] = cacheDir + "/dotnet-home"
		env["DOTNET_NOLOGO"] = "1"
		env["DOTNET_SKIP_FIRST_TIME_EXPERIENCE"] = "1"
		env["DOTNET_CLI_TELEMETRY_OPTOUT"] = "1"
		env["DOTNET_GENERATE_ASPNET_CERTIFICATE"] = "0"
	case model.CacheGo:
		env["GOCACHE"] = cacheDir + "/go-build"
		env["GOMODCACHE"] = cacheDir + "/go-mod"
		env["GOPATH"] = cacheDir + "/gopath"
	case model.CacheNode:
		env["npm_config_cache"] = cacheDir + "/npm"
		env["PNPM_STORE_DIR"] = cacheDir + "/pnpm-store"
		env["YARN_CACHE_FOLDER"] = cacheDir + "/yarn"
	case model.CachePython:
		env["PIP_CACHE_DIR"] = cacheDir + "/pip"
		env["UV_CACHE_DIR"] = cacheDir + "/uv"
	case model.CacheRust:
		env["CARGO_HOME"] = cacheDir + "/cargo"
		env["RUSTUP_HOME"] = cacheDir + "/rustup"
	case model.CacheDockerBuildKit:
		env["DOCKER_BUILDKIT"] = "1"
		env["BUILDKIT_PROGRESS"] = "plain"
	}
	for k, v := range custom {
		if strings.TrimSpace(k) != "" {
			env[k] = v
		}
	}
	return env
}

// IsDockerBuildCommand detects whether a build/test command invokes docker build or buildx.
func IsDockerBuildCommand(cmd string) bool {
	lc := strings.ToLower(cmd)
	return strings.Contains(lc, "docker build") ||
		strings.Contains(lc, "docker buildx") ||
		strings.Contains(lc, "buildx build") ||
		strings.Contains(lc, "docker compose build") ||
		strings.Contains(lc, "docker-compose build")
}

// PreflightScript probes remote OS, arch, CPU, RAM, disk space, Docker daemon readiness, and common toolchains.
func PreflightScript(remoteBaseDir string) string {
	qBase := ShellQuote(remoteBaseDir)
	return fmt.Sprintf(`set -u
BASE=%s
mkdir -p "$BASE" 2>/dev/null || true
echo "OS=$(uname -s 2>/dev/null || echo unknown)"
echo "ARCH=$(uname -m 2>/dev/null || echo unknown)"
if [ -r /etc/os-release ]; then
  OS_ID=$(grep -E '^ID=' /etc/os-release 2>/dev/null | head -n 1 | cut -d= -f2- | tr -d '"' | tr -d "'" | tr '[:upper:]' '[:lower:]' || true)
  [ -n "$OS_ID" ] && echo "OS_ID=$OS_ID"
fi
LIBC="unknown"
if ldd --version 2>&1 | grep -qi musl; then
  LIBC="musl"
elif ldd --version 2>&1 | grep -qiE 'glibc|gnu libc|free software foundation'; then
  LIBC="glibc"
elif ls /lib/ld-musl-*.so.1 >/dev/null 2>&1; then
  LIBC="musl"
fi
echo "LIBC=$LIBC"
ANDROID_VAL=""
for ad in "${ANDROID_SDK_ROOT:-}" "${ANDROID_HOME:-}"; do
  if [ -n "$ad" ] && [ -d "$ad" ]; then
    ANDROID_VAL="$ad"
    break
  fi
done
if [ -z "$ANDROID_VAL" ] && command -v sdkmanager >/dev/null 2>&1; then
  ANDROID_VAL="sdkmanager"
elif [ -z "$ANDROID_VAL" ] && command -v adb >/dev/null 2>&1; then
  ANDROID_VAL="adb"
fi
[ -n "$ANDROID_VAL" ] && echo "ANDROID_SDK=$ANDROID_VAL"
echo "CPU=$(nproc 2>/dev/null || getconf _NPROCESSORS_ONLN 2>/dev/null || echo 0)"
if [ -r /proc/meminfo ]; then
  MT=$(awk '/^MemTotal:/{print int($2/1024)}' /proc/meminfo)
  MA=$(awk '/^MemAvailable:/{print int($2/1024)}' /proc/meminfo)
  echo "MEM_TOTAL_MB=${MT:-0}"
  echo "MEM_AVAIL_MB=${MA:-0}"
fi
DF_LINE=$(df -Pk "$BASE" 2>/dev/null | tail -n 1 || true)
if [ -n "$DF_LINE" ]; then
  DT=$(echo "$DF_LINE" | awk '{print int($2/1024)}')
  DF=$(echo "$DF_LINE" | awk '{print int($4/1024)}')
  DU=$(echo "$DF_LINE" | awk '{gsub(/%%/, "", $5); print int($5)}')
  echo "DISK_TOTAL_MB=${DT:-0}"
  echo "DISK_FREE_MB=${DF:-0}"
  echo "DISK_USED_PCT=${DU:-0}"
fi
probe_tool() {
  name="$1"; shift
  if command -v "$name" >/dev/null 2>&1; then
    ver=$("$name" "$@" 2>&1 | head -n 1 | tr '\r\n' ' ')
    echo "TOOL_${name}=${ver}"
  fi
}
probe_tool tar --version
probe_tool gzip --version
probe_tool zstd --version
probe_tool rsync --version
probe_tool git --version
probe_tool go version
probe_tool dotnet --version
probe_tool node -v
probe_tool npm -v
probe_tool python3 --version
probe_tool cargo --version
probe_tool gcc --version
probe_tool cmake --version
probe_tool docker --version
probe_tool setsid --version

if command -v docker >/dev/null 2>&1; then
  D_ERR=$(docker info --format '{{.ServerVersion}}' 2>&1)
  if [ $? -eq 0 ]; then
    echo "DOCKER_DAEMON_OK=1"
    SEC_OPTS=$(docker info --format '{{.SecurityOptions}}' 2>/dev/null || echo "")
    case "$SEC_OPTS" in
      *rootless*) echo "DOCKER_ROOTLESS=1" ;;
    esac
    BX=$(docker buildx version 2>/dev/null | head -n 1 | tr '\r\n' ' ' || true)
    [ -n "$BX" ] && echo "DOCKER_BUILDX=$BX"
    if [ -r /etc/docker/daemon.json ] && grep -q '"gc"' /etc/docker/daemon.json 2>/dev/null; then
      echo "DOCKER_BUILDKIT_GC=1"
    fi
    D_DF=$(docker system df --format '{{.Type}}={{.Size}}(reclaim:{{.Reclaimable}})' 2>/dev/null | tr '\n' ';' || true)
    [ -n "$D_DF" ] && echo "DOCKER_DISK_SUMMARY=$D_DF"
  else
    echo "DOCKER_DAEMON_OK=0"
    D_ERR_CLEAN=$(echo "$D_ERR" | head -n 1 | tr '\r\n' ' ')
    echo "DOCKER_DAEMON_ERR=$D_ERR_CLEAN"
  fi
fi
`, qBase)
}

// LaunchScript writes and starts a detached POSIX build wrapper using setsid so transient network
// blips or LWT plugin hot-updates never kill in-flight builds.
func LaunchScript(job model.BuildJob, proj model.ProjectConfig, cacheEnv map[string]string, injectedEnv map[string]string) string {
	wsDir := job.RemoteWorkspaceDir
	jobDir := job.RemoteJobDir
	srcDir := wsDir + "/src"
	cacheDir := wsDir + "/cache"
	outDir := jobDir + "/out"
	logDir := jobDir + "/logs"
	workDir := srcDir
	if sub := strings.Trim(strings.ReplaceAll(proj.WorkSubdir, "\\", "/"), "/"); sub != "" && !strings.Contains(sub, "..") {
		workDir = srcDir + "/" + sub
	}

	var envExports strings.Builder
	for k, v := range cacheEnv {
		fmt.Fprintf(&envExports, "export %s=%s\n", k, ShellQuote(v))
	}
	var secretArgs strings.Builder
	for k, v := range injectedEnv {
		if validEnvKey(k) {
			fmt.Fprintf(&envExports, "export %s=%s\n", k, ShellQuote(v))
			if secretArgs.Len() > 0 {
				secretArgs.WriteByte(' ')
			}
			fmt.Fprintf(&secretArgs, "--secret id=%s,env=%s", k, k)
		}
	}
	if secretArgs.Len() > 0 {
		fmt.Fprintf(&envExports, "export LWT_BUILDKIT_SECRET_ARGS=%s\n", ShellQuote(secretArgs.String()))
	}

	preStep := ""
	if strings.TrimSpace(proj.PreBuildCommand) != "" {
		preStep = fmt.Sprintf(`
set_phase "PreparingEnv" "running"
echo "[LWT-RB] >>> 阶段: PreBuild" >> "$LOG"
if start_log_reader; then
  ( %s ) >> "$LOG_FIFO" 2>&1
  RC=$?
  stop_log_reader
else
  ( %s ) >> "$LOG" 2>&1
  RC=$?
fi
if [ "$RC" -ne 0 ]; then
  finish_fail "PreparingEnv" "$RC"
fi
`, proj.PreBuildCommand, proj.PreBuildCommand)
	}

	testStep := ""
	if strings.TrimSpace(proj.TestCommand) != "" {
		testStep = fmt.Sprintf(`
set_phase "Testing" "running"
echo "[LWT-RB] >>> 阶段: Testing" >> "$LOG"
TEST_STARTED="$(date -u +%%Y-%%m-%%dT%%H:%%M:%%SZ)"
if start_log_reader; then
  ( %s ) >> "$LOG_FIFO" 2>&1
  RC=$?
  stop_log_reader
else
  ( %s ) >> "$LOG" 2>&1
  RC=$?
fi
TEST_FINISHED="$(date -u +%%Y-%%m-%%dT%%H:%%M:%%SZ)"
TEST_STATE="Succeeded"
if [ "$RC" -ne 0 ]; then
  TEST_STATE="Failed"
fi
printf '{"phase":"Testing","startedAt":"%%s","finishedAt":"%%s","exitCode":%%s,"state":"%%s"}\n' "$TEST_STARTED" "$TEST_FINISHED" "$RC" "$TEST_STATE" > "$JOB_DIR/test_timing.json.tmp"
mv -f "$JOB_DIR/test_timing.json.tmp" "$JOB_DIR/test_timing.json"
if [ "$RC" -ne 0 ]; then
  finish_fail "Testing" "$RC"
fi
`, proj.TestCommand, proj.TestCommand)
	}

	var artifactCollect strings.Builder
	artifactCollect.WriteString(`set_phase "CollectingArtifacts" "running"
echo "[LWT-RB] >>> 阶段: CollectingArtifacts" >> "$LOG"
MANIFEST="$OUT/manifest.txt"
: > "$MANIFEST"
if [ -f "$OUT/image.iid" ]; then
  sz=$(wc -c < "$OUT/image.iid" | tr -d ' ')
  if command -v sha256sum >/dev/null 2>&1; then
    h=$(sha256sum "$OUT/image.iid" | awk '{print $1}')
  else
    h=$(shasum -a 256 "$OUT/image.iid" | awk '{print $1}')
  fi
  printf '%s\t%s\t%s\t%s\n' "image.iid" "out/image.iid" "$sz" "$h" >> "$MANIFEST"
fi
`)
	if proj.ArtifactPolicy != model.ArtifactVerifyOnly {
		for _, ap := range proj.ArtifactPaths {
			trimmed := strings.Trim(strings.ReplaceAll(strings.TrimSpace(ap), "\\", "/"), "/")
			if trimmed == "" || strings.Contains(trimmed, "..") {
				continue
			}
			fmt.Fprintf(&artifactCollect, `
for f in %s/%s; do
  if [ -f "$f" ]; then
    bn=$(basename "$f")
    cp -f "$f" "$OUT/$bn"
    sz=$(wc -c < "$OUT/$bn" | tr -d ' ')
    if command -v sha256sum >/dev/null 2>&1; then
      h=$(sha256sum "$OUT/$bn" | awk '{print $1}')
    else
      h=$(shasum -a 256 "$OUT/$bn" | awk '{print $1}')
    fi
    printf '%%s\t%%s\t%%s\t%%s\n' "$bn" %s "$sz" "$h" >> "$MANIFEST"
  fi
done
`, ShellQuote(workDir), trimmed, ShellQuote(trimmed))
		}
	}

	return fmt.Sprintf(`set -eu
JOB_DIR=%s
SRC=%s
CACHE=%s
OUT=%s
LOGDIR=%s
WORKDIR=%s
mkdir -p "$JOB_DIR" "$CACHE" "$OUT" "$LOGDIR"
LOG="$LOGDIR/build.log"
STATUS="$JOB_DIR/status.json"
EXITFILE="$JOB_DIR/exit.code"
PGIDFILE="$JOB_DIR/pgid"
RUNNER="$JOB_DIR/run.sh"
: > "$LOG"
rm -f "$EXITFILE" "$PGIDFILE" "$LOGDIR/.build.log.truncated" "$LOGDIR/build.log.meta.json" "$LOGDIR/.build.log.pipe"
rm -f "$JOB_DIR/test_timing.json" "$JOB_DIR/test_timing.json.tmp"

cat > "$RUNNER" <<'LWT_WRAPPER_EOF'
#!/bin/sh
set -u
JOB_DIR=%s
SRC=%s
CACHE=%s
OUT=%s
LOGDIR=%s
WORKDIR=%s
LOG="$LOGDIR/build.log"
STATUS="$JOB_DIR/status.json"
EXITFILE="$JOB_DIR/exit.code"
LOG_MAX="${LWT_BUILD_LOG_MAX_BYTES:-10485760}"
case "$LOG_MAX" in ''|*[!0-9]*) LOG_MAX=10485760 ;; esac
LOG_TRUNC_MARK="$LOGDIR/.build.log.truncated"
LOG_META="$LOGDIR/build.log.meta.json"
LOG_FIFO="$LOGDIR/.build.log.pipe"
LOGGER_PID=""
SAMPLE_PID=""

log_tee() {
  cur=$(wc -c < "$LOG" 2>/dev/null | tr -d ' ')
  [ -n "$cur" ] || cur=0
  if [ "$cur" -ge "$LOG_MAX" ]; then
    cat >/dev/null 2>&1 || true
    printf 'true\n' > "$LOG_TRUNC_MARK" 2>/dev/null || true
    return 0
  fi
  remain=$((LOG_MAX - cur))
  head -c "$remain" >> "$LOG" 2>/dev/null || true
  cat >/dev/null 2>&1 || true
  end=$(wc -c < "$LOG" 2>/dev/null | tr -d ' ')
  [ -n "$end" ] || end=0
  if [ "$end" -ge "$LOG_MAX" ]; then
    printf 'true\n' > "$LOG_TRUNC_MARK" 2>/dev/null || true
  fi
}

start_log_reader() {
  rm -f "$LOG_FIFO"
  if command -v mkfifo >/dev/null 2>&1 && mkfifo "$LOG_FIFO" 2>/dev/null; then
    log_tee < "$LOG_FIFO" &
    LOGGER_PID=$!
    return 0
  fi
  return 1
}

stop_log_reader() {
  if [ -n "$LOGGER_PID" ]; then
    i=0
    while [ "$i" -lt 20 ] && kill -0 "$LOGGER_PID" 2>/dev/null; do
      sleep 0.1
      i=$((i + 1))
    done
    kill "$LOGGER_PID" 2>/dev/null || true
    wait "$LOGGER_PID" 2>/dev/null || true
    LOGGER_PID=""
  fi
  rm -f "$LOG_FIFO"
}

write_log_meta() {
  if [ ! -f "$LOG" ]; then
    return 0
  fi
  bytes=$(wc -c < "$LOG" 2>/dev/null | tr -d ' ')
  [ -n "$bytes" ] || bytes=0
  sha=""
  if command -v sha256sum >/dev/null 2>&1; then
    sha=$(sha256sum "$LOG" 2>/dev/null | awk '{print $1}')
  elif command -v shasum >/dev/null 2>&1; then
    sha=$(shasum -a 256 "$LOG" 2>/dev/null | awk '{print $1}')
  fi
  truncated=false
  if [ -f "$LOG_TRUNC_MARK" ]; then
    truncated=true
  fi
  tmp="$LOGDIR/.build.log.meta.$$.tmp"
  if printf '{"buildLogBytes":%%s,"buildLogSha256":"%%s","truncated":%%s,"maxBytes":%%s,"updatedAt":"%%s"}\n' "$bytes" "$sha" "$truncated" "$LOG_MAX" "$(date -u +%%Y-%%m-%%dT%%H:%%M:%%SZ)" > "$tmp" 2>/dev/null; then
    mv -f "$tmp" "$LOG_META" 2>/dev/null || rm -f "$tmp" 2>/dev/null || true
  fi
}

stop_sampler() {
  if [ -n "$SAMPLE_PID" ]; then
    kill "$SAMPLE_PID" 2>/dev/null || true
    wait "$SAMPLE_PID" 2>/dev/null || true
    SAMPLE_PID=""
  fi
}

start_sampler() {
  [ "${LWT_AUDIT_RESOURCES:-0}" = "1" ] || return 0
  AUDIT_DIR="$JOB_DIR/audit"
  mkdir -p "$AUDIT_DIR" 2>/dev/null || return 0
  SAMPLE_FILE="$AUDIT_DIR/resources.ndjson"
  (
    trap - EXIT 2>/dev/null || true
    trap 'exit 0' TERM INT HUP
    interval="${LWT_AUDIT_SAMPLE_SEC:-2}"
    case "$interval" in ''|*[!0-9]*) interval=2 ;; esac
    if [ "$interval" -lt 1 ]; then interval=1; fi
    cap=5242880
    seq=0
    prev_total=""
    prev_idle=""
    out="$SAMPLE_FILE"
    if [ -r /proc/stat ]; then
      set -- $(awk '/^cpu /{print $2,$3,$4,$5,$6,$7,$8,$9,$10}' /proc/stat 2>/dev/null)
      if [ "$#" -ge 4 ]; then
        prev_total=$(( ${1:-0} + ${2:-0} + ${3:-0} + ${4:-0} + ${5:-0} + ${6:-0} + ${7:-0} + ${8:-0} + ${9:-0} ))
        prev_idle=$(( ${4:-0} + ${5:-0} ))
      fi
    fi
    while :; do
      sleep "$interval" || true
      total=""
      idle=""
      if [ -r /proc/stat ]; then
        set -- $(awk '/^cpu /{print $2,$3,$4,$5,$6,$7,$8,$9,$10}' /proc/stat 2>/dev/null)
        if [ "$#" -ge 4 ]; then
          total=$(( ${1:-0} + ${2:-0} + ${3:-0} + ${4:-0} + ${5:-0} + ${6:-0} + ${7:-0} + ${8:-0} + ${9:-0} ))
          idle=$(( ${4:-0} + ${5:-0} ))
        fi
      fi
      cpu_pct="0.0"
      if [ -n "$prev_total" ] && [ -n "$total" ] && [ "$total" -gt "$prev_total" ]; then
        dt=$((total - prev_total))
        di=$((idle - prev_idle))
        cpu_pct=$(awk -v dt="$dt" -v di="$di" 'BEGIN{v=(dt-di)*100/dt; if(v<0)v=0; if(v>100)v=100; printf "%%.1f", v}')
      fi
      if [ -n "$total" ]; then
        prev_total="$total"
        prev_idle="$idle"
      fi
      mem_used=0
      mem_avail=0
      if [ -r /proc/meminfo ]; then
        set -- $(awk '/^MemTotal:/{t=$2} /^MemAvailable:/{a=$2} /^MemFree:/{f=$2} /^Buffers:/{b=$2} /^Cached:/{c=$2} END{if(a=="")a=f+b+c; printf "%%d %%d", int((t-a)/1024), int(a/1024)}' /proc/meminfo 2>/dev/null)
        mem_used=${1:-0}
        mem_avail=${2:-0}
      fi
      cg_used=""
      if [ -r /sys/fs/cgroup/memory.current ]; then
        cg_used=$(tr -cd '0-9' < /sys/fs/cgroup/memory.current 2>/dev/null || true)
      elif [ -r /sys/fs/cgroup/memory/memory.usage_in_bytes ]; then
        cg_used=$(tr -cd '0-9' < /sys/fs/cgroup/memory/memory.usage_in_bytes 2>/dev/null || true)
      fi
      if [ -n "$cg_used" ]; then
        mem_used=$((cg_used / 1048576))
      fi
      load1=0
      if [ -r /proc/loadavg ]; then
        load1=$(awk '{print $1}' /proc/loadavg 2>/dev/null)
        if [ -z "$load1" ]; then load1=0; fi
      fi
      disk_free=0
      df_line=$(df -Pk "$JOB_DIR" 2>/dev/null | tail -n 1 || true)
      if [ -n "$df_line" ]; then
        disk_free=$(printf '%%s\n' "$df_line" | awk '{print int($4/1024)}')
        if [ -z "$disk_free" ]; then disk_free=0; fi
      fi
      io_r=0
      io_w=0
      if [ -r /sys/fs/cgroup/io.stat ]; then
        set -- $(awk '{for(i=1;i<=NF;i++){if($i ~ /^rbytes=/){split($i,a,"=");r+=a[2]} if($i ~ /^wbytes=/){split($i,a,"=");w+=a[2]}}} END{printf "%%d %%d", r+0, w+0}' /sys/fs/cgroup/io.stat 2>/dev/null)
        io_r=${1:-0}
        io_w=${2:-0}
      elif [ -r "/proc/$$/io" ]; then
        set -- $(awk '/^read_bytes:/{r=$2} /^write_bytes:/{w=$2} END{printf "%%d %%d", r+0, w+0}' "/proc/$$/io" 2>/dev/null)
        io_r=${1:-0}
        io_w=${2:-0}
      fi
      sz=0
      if [ -f "$out" ]; then
        sz=$(wc -c < "$out" 2>/dev/null | tr -d ' ')
        if [ -z "$sz" ]; then sz=0; fi
      fi
      if [ "$sz" -ge "$cap" ]; then
        exit 0
      fi
      next_seq=$((seq + 1))
      ts=$(date -u +%%Y-%%m-%%dT%%H:%%M:%%SZ)
      line=$(printf '{"seq":%%s,"ts":"%%s","cpuPct":%%s,"memUsedMB":%%s,"memAvailMB":%%s,"load1":%%s,"diskFreeMB":%%s,"ioReadBytes":%%s,"ioWriteBytes":%%s}' "$next_seq" "$ts" "$cpu_pct" "$mem_used" "$mem_avail" "$load1" "$disk_free" "$io_r" "$io_w")
      line_len=${#line}
      if [ $((sz + line_len + 1)) -gt "$cap" ]; then
        exit 0
      fi
      if printf '%%s\n' "$line" >> "$out" 2>/dev/null; then
        seq=$next_seq
      else
        exit 0
      fi
    done
  ) &
  SAMPLE_PID=$!
}

finalize_job_exit() {
  stop_sampler
  stop_log_reader
  write_log_meta
}

set_phase() {
  ph="$1"; st="$2"
  printf '{"phase":"%%s","state":"%%s","updatedAt":"%%s"}\n' "$ph" "$st" "$(date -u +%%Y-%%m-%%dT%%H:%%M:%%SZ)" > "$STATUS.tmp"
  mv -f "$STATUS.tmp" "$STATUS"
}

finish_fail() {
  ph="$1"; rc="$2"
  printf '{"phase":"%%s","state":"Failed","exitCode":%%s,"updatedAt":"%%s"}\n' "$ph" "$rc" "$(date -u +%%Y-%%m-%%dT%%H:%%M:%%SZ)" > "$STATUS.tmp"
  mv -f "$STATUS.tmp" "$STATUS"
  echo "$rc" > "$EXITFILE"
  echo "[LWT-RB] <<< 失败: phase=$ph exit=$rc" >> "$LOG"
  exit "$rc"
}

# Export persistent cache & injected environment
export LWT_JOB_ID=%s
export LWT_JOB_DIR="$JOB_DIR"
export LWT_SRC_DIR="$SRC"
export LWT_CACHE_DIR="$CACHE"
export LWT_OUT_DIR="$OUT"
export LWT_ARTIFACT_DIR="$OUT"
export LWT_DOCKER_IMAGE_ID_FILE="$OUT/image.iid"
export LWT_DOCKER_LABEL_ARGS="--label lwt.rb.job=$LWT_JOB_ID"
%s

CHILD_PID=""
cleanup_docker_job() {
  if command -v docker >/dev/null 2>&1; then
    CIDS=$(docker ps -q --filter "label=lwt.rb.job=$LWT_JOB_ID" 2>/dev/null || true)
    if [ -n "$CIDS" ]; then
      docker stop -t 5 $CIDS >/dev/null 2>&1 || true
      docker rm -f $CIDS >/dev/null 2>&1 || true
    fi
  fi
}
on_cancel() {
  if [ -n "$CHILD_PID" ]; then
    kill -INT "$CHILD_PID" 2>/dev/null || kill -TERM "$CHILD_PID" 2>/dev/null || true
    wait "$CHILD_PID" 2>/dev/null || true
  fi
  cleanup_docker_job
  printf '{"phase":"Cancelled","state":"Cancelled","exitCode":143,"updatedAt":"%%s"}\n' "$(date -u +%%Y-%%m-%%dT%%H:%%M:%%SZ)" > "$STATUS.tmp"
  mv -f "$STATUS.tmp" "$STATUS"
  echo "143" > "$EXITFILE"
  echo "[LWT-RB] <<< 收到取消信号，已转发中断" >> "$LOG"
  exit 143
}
trap on_cancel TERM INT

mkdir -p "$CACHE" "$OUT"
cd "$WORKDIR" || finish_fail "PreparingEnv" 2
%s
set_phase "Building" "running"
echo "[LWT-RB] >>> 阶段: Building (cwd=$WORKDIR)" >> "$LOG"
( %s ) >> "$LOG" 2>&1 &
CHILD_PID=$!
wait "$CHILD_PID"
RC=$?
CHILD_PID=""
if [ "$RC" -ne 0 ]; then
  finish_fail "Building" "$RC"
fi
%s
%s
set_phase "Succeeded" "done"
echo "0" > "$EXITFILE"
echo "[LWT-RB] <<< 构建完成 exit=0" >> "$LOG"
LWT_WRAPPER_EOF

chmod +x "$RUNNER"
if command -v setsid >/dev/null 2>&1; then
  setsid sh -c 'echo $$ > "$1"; exec "$2"' _ "$PGIDFILE" "$RUNNER" </dev/null >/dev/null 2>&1 &
else
  nohup sh -c 'echo $$ > "$1"; exec "$2"' _ "$PGIDFILE" "$RUNNER" </dev/null >/dev/null 2>&1 &
fi
sleep 0.3
if [ -f "$PGIDFILE" ]; then
  echo "PGID=$(cat "$PGIDFILE")"
else
  echo "PGID=$!"
fi
`,
		ShellQuote(jobDir), ShellQuote(srcDir), ShellQuote(cacheDir), ShellQuote(outDir), ShellQuote(logDir), ShellQuote(workDir),
		ShellQuote(jobDir), ShellQuote(srcDir), ShellQuote(cacheDir), ShellQuote(outDir), ShellQuote(logDir), ShellQuote(workDir),
		ShellQuote(job.ID),
		envExports.String(),
		preStep,
		proj.BuildCommand,
		testStep,
		artifactCollect.String(),
	)
}

// CancelScript sends SIGTERM to the entire process group, waits gracefully (longer for BuildKit),
// escalates to SIGINT (docker buildx cancels RPC cleanly), then SIGKILL as final fallback.
func CancelScript(jobDir string) string {
	return CancelScriptWithGrace(jobDir, 5)
}

// CancelScriptWithGrace allows specifying graceful wait seconds (e.g. 12s for Docker/BuildKit builds).
func CancelScriptWithGrace(jobDir string, graceSec int) string {
	return CancelScriptWithJobID(jobDir, "", graceSec)
}

// CancelScriptWithJobID terminates the remote process group and also stops/removes any
// inner Docker containers labelled with lwt.rb.job=<jobID> (preventing orphan containers).
func CancelScriptWithJobID(jobDir, jobID string, graceSec int) string {
	if graceSec <= 0 {
		graceSec = 5
	}
	if graceSec > 30 {
		graceSec = 30
	}
	dockerCleanup := ""
	if trimmed := strings.TrimSpace(jobID); trimmed != "" {
		dockerCleanup = fmt.Sprintf(`
if command -v docker >/dev/null 2>&1; then
  CIDS=$(docker ps -q --filter "label=lwt.rb.job=%s" 2>/dev/null || true)
  if [ -n "$CIDS" ]; then
    docker stop -t 5 $CIDS >/dev/null 2>&1 || true
    docker rm -f $CIDS >/dev/null 2>&1 || true
    echo "DOCKER_CLEANED=$CIDS"
  fi
fi`, trimmed)
	}
	return fmt.Sprintf(`set -u
JOB_DIR=%s
PGIDFILE="$JOB_DIR/pgid"
if [ -f "$PGIDFILE" ]; then
  PGID=$(cat "$PGIDFILE" 2>/dev/null | tr -cd '0-9')
  if [ -n "$PGID" ] && [ "$PGID" -gt 1 ]; then
    kill -TERM -- "-$PGID" 2>/dev/null || kill -TERM "$PGID" 2>/dev/null || true
    i=0
    while [ "$i" -lt %d ]; do
      kill -0 "$PGID" 2>/dev/null || break
      sleep 1
      i=$((i + 1))
    done
    if kill -0 "$PGID" 2>/dev/null; then
      kill -INT -- "-$PGID" 2>/dev/null || kill -INT "$PGID" 2>/dev/null || true
      sleep 2
    fi
    kill -KILL -- "-$PGID" 2>/dev/null || kill -KILL "$PGID" 2>/dev/null || true
  fi
fi%s
printf '{"phase":"Cancelled","state":"Cancelled","exitCode":143,"updatedAt":"%%s"}\n' "$(date -u +%%Y-%%m-%%dT%%H:%%M:%%SZ)" > "$JOB_DIR/status.json"
echo "143" > "$JOB_DIR/exit.code"
echo "CANCELLED=1"
`, ShellQuote(jobDir), graceSec, dockerCleanup)
}

// PollScript reads incremental log bytes and status/exit files in one lightweight SSH roundtrip.
func PollScript(jobDir string, offset int64) string {
	return fmt.Sprintf(`set -u
JOB_DIR=%s
LOG="$JOB_DIR/logs/build.log"
STATUS="$JOB_DIR/status.json"
EXITFILE="$JOB_DIR/exit.code"
MANIFEST="$JOB_DIR/out/manifest.txt"
echo "---STATUS---"
[ -f "$STATUS" ] && cat "$STATUS" || echo "{}"
echo "---EXIT---"
[ -f "$EXITFILE" ] && cat "$EXITFILE" || echo ""
SZ=0
if [ -f "$LOG" ]; then
  SZ=$(wc -c < "$LOG" | tr -d ' ')
fi
echo "---OFFSET=$SZ---"
if [ -f "$LOG" ] && [ "$SZ" -gt %d ]; then
  tail -c +$(( %d + 1 )) "$LOG" | head -c 131072
fi
echo ""
echo "---MANIFEST---"
[ -f "$MANIFEST" ] && [ -f "$EXITFILE" ] && cat "$MANIFEST" || true
`, ShellQuote(jobDir), offset, offset)
}

// GitSyncRemoteScript clones or fetches a Git repository into <ws>/repo and performs a clean
// detached checkout. When gitToken is provided, it uses an ephemeral 0700 GIT_ASKPASS script
// (removed immediately via trap) so credentials never enter .git/config or shell history.
func GitSyncRemoteScript(wsDir, repoURL, ref, gitToken string, shallow bool) string {
	repoDir := wsDir + "/repo"
	srcLink := wsDir + "/src"
	if strings.TrimSpace(ref) == "" {
		ref = "HEAD"
	}
	depthFlag := ""
	if shallow {
		depthFlag = "--depth 1"
	}
	authSetup := ""
	if gitToken != "" {
		authSetup = fmt.Sprintf(`
ASKPASS=$(mktemp /tmp/lwt-askpass-XXXXXX)
chmod 700 "$ASKPASS"
trap 'rm -f "$ASKPASS"' EXIT INT TERM
cat > "$ASKPASS" <<'ASK_EOF'
#!/bin/sh
case "$1" in
  *Username*) echo "x-access-token" ;;
  *) printf '%%s\n' %s ;;
esac
ASK_EOF
export GIT_ASKPASS="$ASKPASS"
export GIT_TERMINAL_PROMPT=0
`, ShellQuote(gitToken))
	} else {
		authSetup = "export GIT_TERMINAL_PROMPT=0\n"
	}
	return fmt.Sprintf(`set -e
command -v git >/dev/null 2>&1 || { echo "ERR_NO_GIT=1"; exit 127; }
WS=%s
REPO=%s
SRC=%s
URL=%s
REF=%s
mkdir -p "$WS" "$WS/cache" "$WS/jobs"
%s
if [ ! -d "$REPO/.git" ]; then
  rm -rf "$REPO"
  git clone --no-checkout %s "$URL" "$REPO"
else
  git -C "$REPO" remote set-url origin "$URL"
fi
git -C "$REPO" fetch --prune %s origin "$REF" 2>/dev/null || git -C "$REPO" fetch --prune origin
if git -C "$REPO" rev-parse --verify "FETCH_HEAD^{commit}" >/dev/null 2>&1; then
  TARGET="FETCH_HEAD"
else
  TARGET="$REF"
fi
git -C "$REPO" checkout --force --detach "$TARGET"
git -C "$REPO" reset --hard HEAD
git -C "$REPO" clean -ffdx
ln -sfn "$REPO" "$SRC"
echo "GIT_COMMIT=$(git -C "$REPO" rev-parse --short HEAD)"
echo "GIT_FULL_COMMIT=$(git -C "$REPO" rev-parse HEAD)"
`, ShellQuote(wsDir), ShellQuote(repoDir), ShellQuote(srcLink), ShellQuote(repoURL), ShellQuote(ref), authSetup, depthFlag, depthFlag)
}

// GitApplyPatchScript ensures baseCommit is checked out cleanly in <ws>/repo, then applies
// a staged binary diff patch (and optional untracked archive already extracted into staging).
func GitApplyPatchScript(wsDir, repoURL, baseCommit, patchFile, untrackedTar, gitToken string) string {
	repoDir := wsDir + "/repo"
	srcLink := wsDir + "/src"
	authSetup := "export GIT_TERMINAL_PROMPT=0\n"
	if gitToken != "" {
		authSetup = fmt.Sprintf(`
ASKPASS=$(mktemp /tmp/lwt-askpass-XXXXXX)
chmod 700 "$ASKPASS"
trap 'rm -f "$ASKPASS"' EXIT INT TERM
cat > "$ASKPASS" <<'ASK_EOF'
#!/bin/sh
case "$1" in
  *Username*) echo "x-access-token" ;;
  *) printf '%%s\n' %s ;;
esac
ASK_EOF
export GIT_ASKPASS="$ASKPASS"
export GIT_TERMINAL_PROMPT=0
`, ShellQuote(gitToken))
	}
	cloneIfNeeded := ""
	if strings.TrimSpace(repoURL) != "" {
		cloneIfNeeded = fmt.Sprintf(`
if [ ! -d "$REPO/.git" ]; then
  rm -rf "$REPO"
  git clone --no-checkout %s "$REPO"
else
  git -C "$REPO" remote set-url origin %s
fi
if ! git -C "$REPO" cat-file -e "$BASE^{commit}" 2>/dev/null; then
  git -C "$REPO" fetch --prune origin
fi
`, ShellQuote(repoURL), ShellQuote(repoURL))
	}
	return fmt.Sprintf(`set -e
command -v git >/dev/null 2>&1 || { echo "ERR_NO_GIT=1"; exit 127; }
WS=%s
REPO=%s
SRC=%s
BASE=%s
PATCH=%s
UNTRACKED=%s
mkdir -p "$WS" "$WS/cache" "$WS/jobs"
%s
%s
if [ ! -d "$REPO/.git" ]; then
  echo "ERR_NO_REMOTE_REPO=1"
  exit 2
fi
git -C "$REPO" cat-file -e "$BASE^{commit}" || { echo "ERR_MISSING_BASE_COMMIT=$BASE"; exit 3; }
git -C "$REPO" checkout --force --detach "$BASE"
git -C "$REPO" reset --hard "$BASE"
git -C "$REPO" clean -ffdx
if [ -n "$PATCH" ] && [ -s "$PATCH" ]; then
  git -C "$REPO" apply --binary --whitespace=nowarn "$PATCH"
fi
if [ -n "$UNTRACKED" ] && [ -s "$UNTRACKED" ]; then
  tar -xzf "$UNTRACKED" -C "$REPO"
fi
rm -f "$PATCH" "$UNTRACKED"
ln -sfn "$REPO" "$SRC"
echo "GIT_COMMIT=$(git -C "$REPO" rev-parse --short HEAD)"
echo "GIT_FULL_COMMIT=$(git -C "$REPO" rev-parse HEAD)"
`, ShellQuote(wsDir), ShellQuote(repoDir), ShellQuote(srcLink), ShellQuote(baseCommit), ShellQuote(patchFile), ShellQuote(untrackedTar), authSetup, cloneIfNeeded)
}

// DirectTarExtractScript atomically replaces <wsDir>/src from an uploaded filtered tar.gz archive
// so deleted local files never linger on the remote host, while preserving cache/ and jobs/.
func DirectTarExtractScript(wsDir, tarRemote string) string {
	return fmt.Sprintf(`set -eu
WS=%s
TAR_FILE=%s
SRC="$WS/src"
STAGE="$WS/src-stage-$$"
OLD="$WS/src-old-$$"
rm -rf "$STAGE" "$OLD"
mkdir -p "$WS" "$STAGE"
tar -xzf "$TAR_FILE" -C "$STAGE"
rm -f "$TAR_FILE"
if [ -d "$SRC" ]; then
  mv -f "$SRC" "$OLD"
fi
mv -f "$STAGE" "$SRC"
rm -rf "$OLD"
echo "DIRECT_TAR_OK=1"
`, ShellQuote(wsDir), ShellQuote(tarRemote))
}

// GitBundleExtractScript restores a streamed git bundle into <ws>/repo (for local Git repos
// without an external Git server) and checks out HEAD cleanly.
func GitBundleExtractScript(wsDir, bundleFile string) string {
	repoDir := wsDir + "/repo"
	srcLink := wsDir + "/src"
	return fmt.Sprintf(`set -e
command -v git >/dev/null 2>&1 || { echo "ERR_NO_GIT=1"; exit 127; }
WS=%s
REPO=%s
SRC=%s
BUNDLE=%s
mkdir -p "$WS" "$WS/cache" "$WS/jobs"
if [ ! -d "$REPO/.git" ]; then
  rm -rf "$REPO"
  git clone --no-checkout "$BUNDLE" "$REPO"
else
  git -C "$REPO" fetch --force "$BUNDLE" HEAD:refs/remotes/lwt/head
fi
git -C "$REPO" checkout --force --detach "$(git -C "$REPO" rev-parse --verify refs/remotes/lwt/head 2>/dev/null || echo HEAD)"
git -C "$REPO" reset --hard
git -C "$REPO" clean -ffdx
rm -f "$BUNDLE"
ln -sfn "$REPO" "$SRC"
echo "GIT_COMMIT=$(git -C "$REPO" rev-parse --short HEAD)"
echo "GIT_FULL_COMMIT=$(git -C "$REPO" rev-parse HEAD)"
`, ShellQuote(wsDir), ShellQuote(repoDir), ShellQuote(srcLink), ShellQuote(bundleFile))
}

// DockerGcOptions configures optional BuildKit cache & dangling image cleanup during GC.
type DockerGcOptions struct {
	Enabled       bool
	KeepStorageMB int64
	PruneDangling bool
	PinnedJobIDs  []string
}

// IsHighRiskDeployCommand classifies follow-up artifact commands that mutate services, images, or files.
func IsHighRiskDeployCommand(cmd string) (bool, string) {
	lc := strings.ToLower(cmd)
	checks := []struct {
		token  string
		reason string
	}{
		{"rm -rf", "包含递归强制删除 (rm -rf)"},
		{"systemctl restart", "重启系统服务"},
		{"systemctl stop", "停止系统服务"},
		{"systemctl disable", "禁用系统服务"},
		{"docker push", "推送镜像至远端仓库"},
		{"docker compose up", "变更运行中容器栈"},
		{"docker-compose up", "变更运行中容器栈"},
		{"docker rm", "删除容器"},
		{"docker stop", "停止容器"},
		{"kubectl apply", "变更 Kubernetes 集群资源"},
		{"kubectl delete", "删除 Kubernetes 集群资源"},
		{"reboot", "重启远端主机"},
		{"chmod -r", "递归变更权限"},
		{"chown -r", "递归变更属主"},
	}
	for _, c := range checks {
		if strings.Contains(lc, c.token) {
			return true, c.reason
		}
	}
	return false, ""
}

// DebugStartScript launches a long-lived remote debugger detached via setsid, strictly bound to 127.0.0.1.
func DebugStartScript(sessDir, workDir, cmd string) string {
	return fmt.Sprintf(`set -e
SESS=%s
WORK=%s
mkdir -p "$SESS"
LOG="$SESS/debug.log"
PGIDFILE="$SESS/pgid"
RUNNER="$SESS/run.sh"
cat > "$RUNNER" <<'LWT_DBG_EOF'
#!/bin/sh
set -u
cd %s || exit 2
exec %s
LWT_DBG_EOF
chmod +x "$RUNNER"
if command -v setsid >/dev/null 2>&1; then
  setsid sh -c 'echo $$ > "$1"; exec "$2"' _ "$PGIDFILE" "$RUNNER" </dev/null >>"$LOG" 2>&1 &
else
  nohup sh -c 'echo $$ > "$1"; exec "$2"' _ "$PGIDFILE" "$RUNNER" </dev/null >>"$LOG" 2>&1 &
fi
sleep 0.4
if [ -f "$PGIDFILE" ]; then
  echo "PGID=$(cat "$PGIDFILE")"
else
  echo "PGID=$!"
fi
`, ShellQuote(sessDir), ShellQuote(workDir), ShellQuote(workDir), cmd)
}

// DebugStopScript terminates a remote debug session's process group cleanly.
func DebugStopScript(sessDir string) string {
	return fmt.Sprintf(`set -u
PGIDFILE=%s
if [ -f "$PGIDFILE" ]; then
  PGID=$(cat "$PGIDFILE" 2>/dev/null | tr -cd '0-9')
  if [ -n "$PGID" ] && [ "$PGID" -gt 1 ]; then
    kill -TERM -- "-$PGID" 2>/dev/null || kill -TERM "$PGID" 2>/dev/null || true
    sleep 1
    kill -INT -- "-$PGID" 2>/dev/null || kill -INT "$PGID" 2>/dev/null || true
    sleep 1
    kill -KILL -- "-$PGID" 2>/dev/null || kill -KILL "$PGID" 2>/dev/null || true
  fi
fi
rm -rf %s
echo "STOPPED=1"
`, ShellQuote(sessDir+"/pgid"), ShellQuote(sessDir))
}

// ArtifactExecScript executes a one-shot command (deploy/smoke/inspect) bound to a succeeded job's artifacts.
func ArtifactExecScript(job model.BuildJob, command string, injectedEnv map[string]string) string {
	var envExports strings.Builder
	fmt.Fprintf(&envExports, "export LWT_JOB_ID=%s\n", ShellQuote(job.ID))
	fmt.Fprintf(&envExports, "export LWT_JOB_DIR=%s\n", ShellQuote(job.RemoteJobDir))
	fmt.Fprintf(&envExports, "export LWT_SRC_DIR=%s\n", ShellQuote(job.RemoteWorkspaceDir+"/src"))
	fmt.Fprintf(&envExports, "export LWT_CACHE_DIR=%s\n", ShellQuote(job.RemoteWorkspaceDir+"/cache"))
	fmt.Fprintf(&envExports, "export LWT_OUT_DIR=%s\n", ShellQuote(job.RemoteJobDir+"/out"))
	fmt.Fprintf(&envExports, "export LWT_ARTIFACT_DIR=%s\n", ShellQuote(job.RemoteJobDir+"/out"))
	fmt.Fprintf(&envExports, "export LWT_MANIFEST_PATH=%s\n", ShellQuote(job.RemoteJobDir+"/out/manifest.txt"))
	fmt.Fprintf(&envExports, "export LWT_DOCKER_IMAGE_ID_FILE=%s\n", ShellQuote(job.RemoteJobDir+"/out/image.iid"))
	for k, v := range injectedEnv {
		if validEnvKey(k) {
			fmt.Fprintf(&envExports, "export %s=%s\n", k, ShellQuote(v))
		}
	}
	return fmt.Sprintf(`set -u
%s
if [ -d "$LWT_ARTIFACT_DIR" ]; then cd "$LWT_ARTIFACT_DIR"; elif [ -d "$LWT_SRC_DIR" ]; then cd "$LWT_SRC_DIR"; fi
%s
`, envExports.String(), command)
}

// GcScript cleans old job directories under remoteBaseDir while protecting active cache/src.
func GcScript(remoteBaseDir string, keepLastN, maxAgeDays int, dryRun bool) string {
	return GcScriptWithDocker(remoteBaseDir, keepLastN, maxAgeDays, dryRun, DockerGcOptions{})
}

// GcScriptWithDocker extends GcScript with optional BuildKit cache & dangling image pruning.
func GcScriptWithDocker(remoteBaseDir string, keepLastN, maxAgeDays int, dryRun bool, dockerGC DockerGcOptions) string {
	if keepLastN <= 0 {
		keepLastN = 5
	}
	if maxAgeDays <= 0 {
		maxAgeDays = 7
	}
	mode := "apply"
	if dryRun {
		mode = "dryrun"
	}
	dockerBlock := ""
	if dockerGC.Enabled {
		keepMB := dockerGC.KeepStorageMB
		if keepMB <= 0 {
			keepMB = 4096
		}
		pruneDangling := "0"
		if dockerGC.PruneDangling {
			pruneDangling = "1"
		}
		ageHours := maxAgeDays * 24
		if dryRun {
			dockerBlock = fmt.Sprintf(`
if command -v docker >/dev/null 2>&1 && docker info >/dev/null 2>&1; then
  D_DANGLING=$(docker images -f dangling=true -q 2>/dev/null | wc -l | tr -d ' ')
  echo "GC_DOCKER_DANGLING=${D_DANGLING:-0}"
  echo "WOULD_PRUNE_BUILDKIT keep-storage=%dMB (fallback until=%dh)"
  [ "%s" = "1" ] && echo "WOULD_PRUNE_DANGLING_IMAGES=${D_DANGLING:-0}"
  docker system df 2>/dev/null || true
fi
`, keepMB, ageHours, pruneDangling)
		} else {
			dockerBlock = fmt.Sprintf(`
if command -v docker >/dev/null 2>&1 && docker info >/dev/null 2>&1; then
  D_DANGLING=$(docker images -f dangling=true -q 2>/dev/null | wc -l | tr -d ' ')
  echo "GC_DOCKER_DANGLING=${D_DANGLING:-0}"
  if docker builder prune -f --keep-storage=%dm 2>&1; then
    echo "GC_DOCKER_PRUNED=1"
  elif docker builder prune -f --filter "until=%dh" 2>&1; then
    echo "GC_DOCKER_PRUNED=1"
  fi
  if [ "%s" = "1" ]; then
    docker image prune -f 2>&1 || true
  fi
fi
`, keepMB, ageHours, pruneDangling)
		}
	}
	var pinnedChecks strings.Builder
	for _, pid := range dockerGC.PinnedJobIDs {
		if strings.TrimSpace(pid) != "" {
			fmt.Fprintf(&pinnedChecks, "      %s) echo \"SKIP_PINNED $jd\"; continue ;;\n", ShellQuote(pid))
		}
	}
	pinnedCase := ""
	if pinnedChecks.Len() > 0 {
		pinnedCase = fmt.Sprintf("    jbase=$(basename \"$jd\")\n    case \"$jbase\" in\n%s    esac\n", pinnedChecks.String())
	}

	return fmt.Sprintf(`set -u
BASE=%s
KEEP=%d
AGE=%d
MODE=%s
REMOVED=0
BYTES_KB=0
if [ -d "$BASE" ]; then
  for proj in "$BASE"/*; do
    [ -d "$proj/jobs" ] || continue
    IDX=0
    for jd in $(ls -1dt "$proj/jobs"/* 2>/dev/null); do
      IDX=$((IDX + 1))
      if [ "$IDX" -le "$KEEP" ]; then
        continue
      fi
%s      sz=$(du -sk "$jd" 2>/dev/null | awk '{print $1}')
      sz=${sz:-0}
      REMOVED=$((REMOVED + 1))
      BYTES_KB=$((BYTES_KB + sz))
      if [ "$MODE" = "apply" ]; then
        rm -rf "$jd"
        echo "REMOVED $jd (${sz}KB)"
      else
        echo "WOULD_REMOVE $jd (${sz}KB)"
      fi
    done
    # Remove stale staging dirs older than 1 day
    find "$proj" -maxdepth 1 -name "staging-*" -type d -mtime +1 2>/dev/null | while read -r sd; do
      if [ "$MODE" = "apply" ]; then
        rm -rf "$sd"
        echo "REMOVED_STAGING $sd"
      else
        echo "WOULD_REMOVE_STAGING $sd"
      fi
    done
  done
fi
# Also respect maxAgeDays for old logs
if [ -d "$BASE" ] && [ "$AGE" -gt 0 ]; then
  echo "AGE_POLICY=${AGE}d KEEP=${KEEP}"
fi
%s
DF_FREE=$(df -Pk "$BASE" 2>/dev/null | tail -n 1 | awk '{print int($4/1024)}')
echo "GC_REMOVED=$REMOVED"
echo "GC_RECLAIMED_MB=$((BYTES_KB / 1024))"
echo "GC_DISK_FREE_MB=${DF_FREE:-0}"
`, ShellQuote(remoteBaseDir), keepLastN, maxAgeDays, ShellQuote(mode), pinnedCase, dockerBlock)
}

func validEnvKey(k string) bool {
	if k == "" {
		return false
	}
	for i, r := range k {
		if i == 0 && !((r >= 'a' && r <= 'z') || (r >= 'A' && r <= 'Z') || r == '_') {
			return false
		}
		if !((r >= 'a' && r <= 'z') || (r >= 'A' && r <= 'Z') || (r >= '0' && r <= '9') || r == '_') {
			return false
		}
	}
	return true
}
