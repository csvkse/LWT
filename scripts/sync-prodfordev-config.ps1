<#
.SYNOPSIS
    同步 ProdForDev 多节点之间的轻量核心配置（默认：70 -> 71）。
.DESCRIPTION
    将源 ProdForDev 节点的核心配置（admin.json、master.key、mount-creds、清理监控历史后的 linuxweb.db、
    ai-gateway / ui-assistant / agents-hub 及其他轻量插件 volumes）安全同步至目标 ProdForDev 节点。
    默认自动跳过大体积工作台运行时（cloudcli / paseo / dsh / home）与节点独立状态（jwt-secret.key / logs / run）。
    写入前自动在目标节点创建回滚备份，同步完成后自动重启目标容器并执行健康探活。
.EXAMPLE
    pwsh -NoProfile -ExecutionPolicy Bypass -File scripts/sync-prodfordev-config.ps1 -SourceNode 70 -TargetNode 71 -DryRun
    pwsh -NoProfile -ExecutionPolicy Bypass -File scripts/sync-prodfordev-config.ps1 -SourceNode 70 -TargetNode 71
    pwsh -NoProfile -ExecutionPolicy Bypass -File scripts/sync-prodfordev-config.ps1 -SourceNode 70 -TargetNode 71 -Mode Full
    pwsh -NoProfile -ExecutionPolicy Bypass -File scripts/sync-prodfordev-config.ps1 -SourceNode 70 -TargetNode 71 -ExcludeSmbMounts
#>
[CmdletBinding()]
param(
    [string]$SourceNode = "70",
    [string]$TargetNode = "71",
    [ValidateSet("Lightweight", "Full")]
    [string]$Mode = "Lightweight",
    [switch]$ExcludeAdmin,
    [switch]$ExcludeSmbMounts,
    [switch]$ExcludeRoot,
    [switch]$IncludeRuntimeVolumes,
    [switch]$NoRestart,
    [switch]$DryRun
)

$ErrorActionPreference = "Stop"

function Write-Step([string]$msg) { Write-Host "`n====> $msg" -ForegroundColor Cyan }
function Write-Ok([string]$msg)   { Write-Host " [OK] $msg" -ForegroundColor Green }
function Write-Warn([string]$msg) { Write-Host " [!] $msg" -ForegroundColor Yellow }

$repoRoot = (Resolve-Path (Join-Path $PSScriptRoot "..")).Path
$envDir = Join-Path $repoRoot "env"

function Resolve-ProdForDevEnvFile([string]$nodeId) {
    $req = $nodeId.Trim()
    $defaultFile = Join-Path $envDir ".env.prodfordev.70"
    $candidate = Join-Path $envDir ".env.prodfordev.$req"
    if (Test-Path -LiteralPath $candidate -PathType Leaf) {
        return (Resolve-Path -LiteralPath $candidate).Path
    }
    if (($req -ieq "default") -and (Test-Path -LiteralPath $defaultFile -PathType Leaf)) {
        return (Resolve-Path -LiteralPath $defaultFile).Path
    }
    if (Test-Path -LiteralPath $defaultFile -PathType Leaf) {
        $raw = Get-Content -LiteralPath $defaultFile -Raw -Encoding UTF8
        if ($raw -match "(?m)^DEPLOY_HOST=.*\.$([regex]::Escape($req))\s*$") {
            return (Resolve-Path -LiteralPath $defaultFile).Path
        }
    }
    throw "ProdForDev node '$req' config not found (expected env/.env.prodfordev.$req)."
}

function Parse-EnvFile([string]$path) {
    $rawContent = Get-Content -LiteralPath $path -Raw -Encoding UTF8
    $map = @{}
    $lines = $rawContent -split "`r?`n"
    $currentKey = $null
    $currentVal = ""
    $inMultiLine = $false
    foreach ($line in $lines) {
        $trimmed = $line.Trim()
        if (-not $inMultiLine) {
            if ($trimmed.StartsWith("#") -or [string]::IsNullOrWhiteSpace($trimmed)) { continue }
            if ($line -match '^([A-Za-z0-9_]+)=(.*)$') {
                $currentKey = $matches[1]
                $valPart = $matches[2]
                if ($valPart.StartsWith('"') -and -not ($valPart.EndsWith('"') -and $valPart.Length -gt 1)) {
                    $inMultiLine = $true
                    $currentVal = $valPart.Substring(1) + "`n"
                } else {
                    $map[$currentKey] = $valPart.Trim('"', "'")
                    $currentKey = $null
                }
            }
        } else {
            if ($line.EndsWith('"')) {
                $currentVal += $line.Substring(0, $line.Length - 1)
                $map[$currentKey] = $currentVal
                $inMultiLine = $false
                $currentKey = $null
                $currentVal = ""
            } else {
                $currentVal += $line + "`n"
            }
        }
    }
    return [PSCustomObject]@{
        EnvFile       = $path
        Host          = $map["DEPLOY_HOST"]
        Port          = if ($map["DEPLOY_PORT"]) { [int]$map["DEPLOY_PORT"] } else { 22 }
        User          = if ($map["DEPLOY_USER"]) { $map["DEPLOY_USER"] } else { "root" }
        SshKey        = $map["DEPLOY_SSH_KEY"]
        SshPassword   = $map["DEPLOY_SSH_PASSWORD"]
        ContainerName = if ($map["DOCKER_CONTAINER_NAME"]) { $map["DOCKER_CONTAINER_NAME"] } else { "linuxwebtool-prodfordev" }
        WebPort       = if ($map["WEB_PORT"] -and $map["WEB_PORT"] -ne "5270") { $map["WEB_PORT"] } else { "5272" }
    }
}

$srcEnvPath = Resolve-ProdForDevEnvFile $SourceNode
$dstEnvPath = Resolve-ProdForDevEnvFile $TargetNode

$src = Parse-EnvFile $srcEnvPath
$dst = Parse-EnvFile $dstEnvPath

if ([string]::IsNullOrWhiteSpace($src.Host) -or [string]::IsNullOrWhiteSpace($dst.Host)) {
    throw "Missing DEPLOY_HOST in source or target env file."
}
if ($src.Host -eq $dst.Host -and $src.ContainerName -eq $dst.ContainerName) {
    throw "Source ($($src.Host)/$($src.ContainerName)) and target ($($dst.Host)/$($dst.ContainerName)) are identical. Aborting to prevent self-overwrite."
}

$isFullMode = ($Mode -eq "Full") -or $IncludeRuntimeVolumes
$runtimeVolumeNames = @("cloudcli", "paseo", "dsh", "home")
# Base lightweight sync always excludes large runtime volumes; Full mode streams them directly over LAN.
$excludedVolumes = $runtimeVolumeNames

Write-Step "ProdForDev Config Sync Plan (Mode: $(if ($isFullMode) { 'Full' } else { 'Lightweight' }))"
Write-Host "  Source : Node $SourceNode -> $($src.User)@$($src.Host):$($src.Port) (container: $($src.ContainerName))" -ForegroundColor White
Write-Host "  Target : Node $TargetNode -> $($dst.User)@$($dst.Host):$($dst.Port) (container: $($dst.ContainerName))" -ForegroundColor White
Write-Host "  Include: master.key, linuxweb.db (cleaned), plugins_data/volumes (lightweight)" -ForegroundColor Gray
Write-Host "  Admin  : $(if ($ExcludeAdmin) { 'SKIP (preserve target admin.json)' } else { 'SYNC admin.json + local env WEB_ADMIN_PASSWORD' })" -ForegroundColor Gray
Write-Host "  Mounts : $(if ($ExcludeSmbMounts) { 'SKIP (preserve target mounts)' } else { 'SYNC mount-creds + smb_mount' })" -ForegroundColor Gray
if ($isFullMode) {
    Write-Host "  Runtime: STREAM over LAN -> volumes/$($runtimeVolumeNames -join ', volumes/')" -ForegroundColor Cyan
    Write-Host "  /root  : $(if ($ExcludeRoot) { 'SKIP (-ExcludeRoot)' } else { 'STREAM over LAN -> /root (excluding .npm, .cache, .ssh)' })" -ForegroundColor Cyan
    Write-Host "  Skip   : jwt-secret.key, logs/, run-state.txt, plugins_data/run/" -ForegroundColor Gray
} else {
    Write-Host "  Skip   : jwt-secret.key, logs/, run-state.txt, plugins_data/run/, volumes/$($excludedVolumes -join ', volumes/')" -ForegroundColor Gray
}

if ($DryRun) {
    Write-Ok "DryRun complete. No changes were made."
    exit 0
}

function New-NodeSshAuth($node) {
    $cleanKey = if ($node.SshKey) { $node.SshKey.Replace("\n", "`n").Trim() } else { "" }
    $usePassword = (-not $cleanKey) -and (-not [string]::IsNullOrEmpty($node.SshPassword))
    $keyPath = $null
    $askPassPath = $null

    if ($cleanKey) {
        $keyPath = [System.IO.Path]::GetTempFileName()
        [System.IO.File]::WriteAllText($keyPath, ($cleanKey + "`n"), [System.Text.Encoding]::ASCII)
        if ($IsWindows -or $env:OS -eq 'Windows_NT') {
            & icacls.exe $keyPath /inheritance:r /grant:r "$($env:USERNAME):(R)" | Out-Null
        } else {
            & chmod 600 $keyPath
        }
    } elseif ($usePassword) {
        if ($IsWindows -or $env:OS -eq 'Windows_NT') {
            $askPassPath = Join-Path ([System.IO.Path]::GetTempPath()) ("lwt-askpass-" + [System.Guid]::NewGuid().ToString("N") + ".cmd")
            $askPassBody = "@echo off`r`npowershell -NoProfile -Command `"[Console]::Out.WriteLine(`$env:LWT_SSH_PASSWORD)`"`r`n"
            [System.IO.File]::WriteAllText($askPassPath, $askPassBody, [System.Text.Encoding]::ASCII)
        } else {
            $askPassPath = Join-Path ([System.IO.Path]::GetTempPath()) ("lwt-askpass-" + [System.Guid]::NewGuid().ToString("N") + ".sh")
            $askPassBody = "#!/bin/sh`nprintf '%s\n' `"`$LWT_SSH_PASSWORD`"`n"
            [System.IO.File]::WriteAllText($askPassPath, $askPassBody, [System.Text.UTF8Encoding]::new($false))
            & chmod 700 $askPassPath
        }
    } else {
        throw "Node $($node.Host) has neither DEPLOY_SSH_KEY nor DEPLOY_SSH_PASSWORD configured in $($node.EnvFile)."
    }

    return [PSCustomObject]@{
        KeyPath     = $keyPath
        AskPassPath = $askPassPath
        Password    = $node.SshPassword
        UsePassword = $usePassword
    }
}

function Get-NodeSshArgs($node, $auth) {
    $authArgs = if ($auth.UsePassword) {
        @(
            "-o", "PubkeyAuthentication=no",
            "-o", "PreferredAuthentications=password,keyboard-interactive",
            "-o", "NumberOfPasswordPrompts=1"
        )
    } else {
        @("-i", $auth.KeyPath)
    }
    return $authArgs + @(
        "-p", $node.Port,
        "-o", "StrictHostKeyChecking=no",
        "-o", "UserKnownHostsFile=/dev/null",
        "-o", "LogLevel=ERROR"
    )
}

function Invoke-WithNodeSshEnv($auth, [scriptblock]$action) {
    if (-not $auth.UsePassword) {
        return (& $action)
    }
    $prevAskPass = $env:SSH_ASKPASS
    $prevAskPassReq = $env:SSH_ASKPASS_REQUIRE
    $prevDisplay = $env:DISPLAY
    $prevPass = $env:LWT_SSH_PASSWORD
    try {
        $env:SSH_ASKPASS = $auth.AskPassPath
        $env:SSH_ASKPASS_REQUIRE = "force"
        if (-not $env:DISPLAY) { $env:DISPLAY = "lwt:0" }
        $env:LWT_SSH_PASSWORD = $auth.Password
        return (& $action)
    }
    finally {
        $env:SSH_ASKPASS = $prevAskPass
        $env:SSH_ASKPASS_REQUIRE = $prevAskPassReq
        $env:DISPLAY = $prevDisplay
        $env:LWT_SSH_PASSWORD = $prevPass
    }
}

function Invoke-NodeSsh($node, $auth, [string]$cmd) {
    $cleanCmd = $cmd.Replace("`r`n", "`n")
    $sshArgs = @(Get-NodeSshArgs $node $auth) + @("$($node.User)@$($node.Host)", $cleanCmd)
    $out = Invoke-WithNodeSshEnv $auth { & ssh @sshArgs }
    if ($LASTEXITCODE -ne 0) {
        throw "SSH failed on $($node.Host) (exit $LASTEXITCODE)"
    }
    return ($out -join "`n").Trim()
}

function Invoke-NodeScript($node, $auth, [string]$scriptText) {
    $cleanScript = $scriptText.Replace("`r`n", "`n")
    $sshArgs = @(Get-NodeSshArgs $node $auth) + @("$($node.User)@$($node.Host)", "bash -s")
    $out = Invoke-WithNodeSshEnv $auth { $cleanScript | & ssh @sshArgs }
    if ($LASTEXITCODE -ne 0) {
        throw "Remote script failed on $($node.Host) (exit $LASTEXITCODE): $($out -join "`n")"
    }
    return ($out -join "`n").Trim()
}

$srcAuth = New-NodeSshAuth $src
$dstAuth = New-NodeSshAuth $dst
$stamp = Get-Date -Format "yyyyMMdd-HHmmss"
$localBundle = Join-Path ([System.IO.Path]::GetTempPath()) "lwt-sync-$SourceNode-to-$TargetNode-$stamp.tar.gz"
$remoteSrcBundle = "/tmp/lwt-export-$stamp.tar.gz"
$remoteDstBundle = "/tmp/lwt-import-$stamp.tar.gz"
$remoteDstBackup = "/tmp/lwt-prodfordev-backup-$stamp.tar.gz"

try {
    # 1. Export clean config bundle on source node
    Write-Step "1/4 Exporting cleaned config bundle from Node $SourceNode ($($src.Host))..."
    $excludeAdminFlag = if ($ExcludeAdmin) { "1" } else { "0" }
    $excludeMountsFlag = if ($ExcludeSmbMounts) { "1" } else { "0" }
    $excludeVolCsv = ($excludedVolumes -join ",")

    $exportScript = @'
set -euo pipefail
CONTAINER="__CONTAINER__"
OUT_TAR="__OUT_TAR__"
EXCLUDE_ADMIN="__EXCLUDE_ADMIN__"
EXCLUDE_MOUNTS="__EXCLUDE_MOUNTS__"
EXCLUDE_VOLS="__EXCLUDE_VOLS__"

docker exec -i -e EXCLUDE_ADMIN="$EXCLUDE_ADMIN" -e EXCLUDE_MOUNTS="$EXCLUDE_MOUNTS" -e EXCLUDE_VOLS="$EXCLUDE_VOLS" "$CONTAINER" python3 - <<'PY'
import os, shutil, sqlite3, tarfile, tempfile

DATA_DIR = "/app/data"
STAGE = tempfile.mkdtemp(prefix="lwt-sync-stage-")
OUT_IN_CONTAINER = "/tmp/lwt-sync-export.tar.gz"

exclude_admin = os.environ.get("EXCLUDE_ADMIN") == "1"
exclude_mounts = os.environ.get("EXCLUDE_MOUNTS") == "1"
exclude_vols = set(v.strip() for v in os.environ.get("EXCLUDE_VOLS", "").split(",") if v.strip())

def copy_file_if_exists(rel):
    src = os.path.join(DATA_DIR, rel)
    if os.path.isfile(src):
        dst = os.path.join(STAGE, rel)
        os.makedirs(os.path.dirname(dst), exist_ok=True)
        shutil.copy2(src, dst)

if not exclude_admin:
    copy_file_if_exists("admin.json")
copy_file_if_exists("master.key")

if not exclude_mounts:
    mc = os.path.join(DATA_DIR, "mount-creds")
    if os.path.isdir(mc):
        shutil.copytree(mc, os.path.join(STAGE, "mount-creds"), symlinks=True)

# Consistent SQLite hot backup + strip source-specific telemetry/logs
db_src = os.path.join(DATA_DIR, "linuxweb.db")
if os.path.isfile(db_src):
    db_dst = os.path.join(STAGE, "linuxweb.db")
    src_conn = sqlite3.connect(db_src)
    dst_conn = sqlite3.connect(db_dst)
    try:
        src_conn.backup(dst_conn)
        cur = dst_conn.cursor()
        tables = {r[0] for r in cur.execute("SELECT name FROM sqlite_master WHERE type='table'").fetchall()}
        strip_tables = [
            "system_status_snapshot",
            "system_status_disk_snapshot",
            "system_status_net_snapshot",
            "system_status_process_snapshot",
            "operation_log",
            "execution_record",
        ]
        if exclude_mounts:
            strip_tables.append("smb_mount")
        for t in strip_tables:
            if t in tables:
                cur.execute(f"DELETE FROM [{t}]")
        dst_conn.commit()
        cur.execute("VACUUM")
    finally:
        dst_conn.close()
        src_conn.close()

# Copy plugin volumes (excluding large runtime dirs by default)
vols_src = os.path.join(DATA_DIR, "plugins_data", "volumes")
if os.path.isdir(vols_src):
    vols_dst = os.path.join(STAGE, "plugins_data", "volumes")
    os.makedirs(vols_dst, exist_ok=True)
    for name in sorted(os.listdir(vols_src)):
        if name in exclude_vols:
            continue
        p = os.path.join(vols_src, name)
        if os.path.isdir(p):
            shutil.copytree(p, os.path.join(vols_dst, name), symlinks=True)
        elif os.path.isfile(p):
            shutil.copy2(p, os.path.join(vols_dst, name))

with tarfile.open(OUT_IN_CONTAINER, "w:gz") as tf:
    for item in sorted(os.listdir(STAGE)):
        tf.add(os.path.join(STAGE, item), arcname=item)

shutil.rmtree(STAGE, ignore_errors=True)
size_kb = os.path.getsize(OUT_IN_CONTAINER) // 1024
print(f"EXPORT_OK size_kb={size_kb}")
PY

docker cp "$CONTAINER:/tmp/lwt-sync-export.tar.gz" "$OUT_TAR"
docker exec "$CONTAINER" rm -f /tmp/lwt-sync-export.tar.gz
ls -lh "$OUT_TAR" | awk '{print "BUNDLE_SIZE=" $5}'
'@
    $exportScript = $exportScript.
        Replace("__CONTAINER__", $src.ContainerName).
        Replace("__OUT_TAR__", $remoteSrcBundle).
        Replace("__EXCLUDE_ADMIN__", $excludeAdminFlag).
        Replace("__EXCLUDE_MOUNTS__", $excludeMountsFlag).
        Replace("__EXCLUDE_VOLS__", $excludeVolCsv)

    $expOut = Invoke-NodeScript $src $srcAuth $exportScript
    Write-Host $expOut -ForegroundColor DarkGray
    Write-Ok "Source bundle exported."

    # 2. Transfer bundle via local workstation (base64 over SSH, stripping ANSI/OSC control sequences)
    Write-Step "2/4 Transferring bundle ($($src.Host) -> local -> $($dst.Host))..."
    $b64Raw = Invoke-NodeSsh $src $srcAuth "printf '\n__LWT_B64_BEGIN__\n'; base64 '$remoteSrcBundle'; printf '\n__LWT_B64_END__\n'"
    $b64Raw = [regex]::Replace($b64Raw, "\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)", "")
    $b64Raw = [regex]::Replace($b64Raw, "\x1b\[[0-9;]*[a-zA-Z]", "")
    $m = [regex]::Match($b64Raw, '(?s)__LWT_B64_BEGIN__(.+?)__LWT_B64_END__')
    if (-not $m.Success) {
        throw "Failed to extract base64 bundle from source node."
    }
    $cleanB64 = ($m.Groups[1].Value -replace '\s+', '')
    $bytes = [System.Convert]::FromBase64String($cleanB64)
    if ($bytes.Length -lt 2 -or $bytes[0] -ne 0x1F -or $bytes[1] -ne 0x8B) {
        throw "Downloaded bundle is not a valid gzip archive (magic: 0x$($bytes[0].ToString('X2')) 0x$($bytes[1].ToString('X2')))."
    }
    [System.IO.File]::WriteAllBytes($localBundle, $bytes)

    $uploadArgs = @(Get-NodeSshArgs $dst $dstAuth) + @(
        "$($dst.User)@$($dst.Host)",
        "tr -d '\r\n ' | base64 -d > '$remoteDstBundle'"
    )
    Invoke-WithNodeSshEnv $dstAuth { $cleanB64 | & ssh @uploadArgs }
    if ($LASTEXITCODE -ne 0) { throw "Failed to upload bundle to target node." }
    Write-Ok "Bundle transferred to target node ($([math]::Round($bytes.Length / 1KB, 1)) KB)."

    # 3. Backup target & apply bundle safely
    Write-Step "3/4 Backing up Node $TargetNode and applying synced configuration..."
    $applyScript = @'
set -euo pipefail
CONTAINER="__CONTAINER__"
IN_TAR="__IN_TAR__"
BACKUP_TAR="__BACKUP_TAR__"
EXCLUDE_VOLS="__EXCLUDE_VOLS__"

# Backup current target lightweight config before overwrite
docker exec "$CONTAINER" sh -c '
  cd /app/data && tar -czf /tmp/lwt-pre-sync-backup.tar.gz \
    --exclude="plugins_data/volumes/cloudcli" \
    --exclude="plugins_data/volumes/paseo" \
    --exclude="plugins_data/volumes/dsh" \
    --exclude="plugins_data/volumes/home" \
    --exclude="plugins_data/run" \
    --exclude="logs" \
    --exclude="plugins" \
    . 2>/dev/null || true
'
docker cp "$CONTAINER:/tmp/lwt-pre-sync-backup.tar.gz" "$BACKUP_TAR" 2>/dev/null || true
docker exec "$CONTAINER" rm -f /tmp/lwt-pre-sync-backup.tar.gz

# Copy bundle into target container and extract cleanly (preserving jwt-secret.key & runtime volumes)
docker cp "$IN_TAR" "$CONTAINER:/tmp/lwt-sync-import.tar.gz"
docker exec -i -e EXCLUDE_VOLS="$EXCLUDE_VOLS" "$CONTAINER" python3 - <<'PY'
import os, shutil, tarfile, tempfile

DATA_DIR = "/app/data"
IN_TAR = "/tmp/lwt-sync-import.tar.gz"
STAGE = tempfile.mkdtemp(prefix="lwt-sync-apply-")
exclude_vols = set(v.strip() for v in os.environ.get("EXCLUDE_VOLS", "").split(",") if v.strip())

with tarfile.open(IN_TAR, "r:gz") as tf:
    tf.extractall(STAGE)

for fname in ("admin.json", "master.key", "linuxweb.db"):
    s = os.path.join(STAGE, fname)
    if os.path.isfile(s):
        # Remove stale WAL/SHM sidecars before replacing SQLite DB
        if fname == "linuxweb.db":
            for ext in ("-wal", "-shm"):
                p = os.path.join(DATA_DIR, fname + ext)
                if os.path.exists(p):
                    os.remove(p)
        shutil.copy2(s, os.path.join(DATA_DIR, fname))

mc_src = os.path.join(STAGE, "mount-creds")
if os.path.isdir(mc_src):
    mc_dst = os.path.join(DATA_DIR, "mount-creds")
    if os.path.isdir(mc_dst):
        shutil.rmtree(mc_dst)
    shutil.copytree(mc_src, mc_dst, symlinks=True)

vols_src = os.path.join(STAGE, "plugins_data", "volumes")
if os.path.isdir(vols_src):
    vols_dst = os.path.join(DATA_DIR, "plugins_data", "volumes")
    os.makedirs(vols_dst, exist_ok=True)
    applied = []
    for name in sorted(os.listdir(vols_src)):
        if name in exclude_vols:
            continue
        s = os.path.join(vols_src, name)
        d = os.path.join(vols_dst, name)
        if os.path.exists(d):
            if os.path.isdir(d) and not os.path.islink(d):
                shutil.rmtree(d)
            else:
                os.remove(d)
        if os.path.isdir(s):
            shutil.copytree(s, d, symlinks=True)
        else:
            shutil.copy2(s, d)
        applied.append(name)
    print(f"APPLIED_VOLUMES={len(applied)}")

shutil.rmtree(STAGE, ignore_errors=True)
os.remove(IN_TAR)
print("APPLY_OK")
PY

rm -f "$IN_TAR"
echo "TARGET_BACKUP=$BACKUP_TAR"
'@
    $applyScript = $applyScript.
        Replace("__CONTAINER__", $dst.ContainerName).
        Replace("__IN_TAR__", $remoteDstBundle).
        Replace("__BACKUP_TAR__", $remoteDstBackup).
        Replace("__EXCLUDE_VOLS__", $excludeVolCsv)

    $applyOut = Invoke-NodeScript $dst $dstAuth $applyScript
    Write-Host $applyOut -ForegroundColor DarkGray
    Write-Ok "Target configuration applied (pre-sync backup saved on target host)."

    # 3b. Full mode: stream large workbench runtime volumes + /root directly over LAN (source -> target)
    if ($isFullMode) {
        function Invoke-LanTarStream([string]$label, [string[]]$srcCmdArgs, [string]$dstContainer, [string]$dstDir) {
            $streamPort = Get-Random -Minimum 19100 -Maximum 19899
            $tokenBytes = New-Object byte[] 16
            [System.Security.Cryptography.RandomNumberGenerator]::Fill($tokenBytes)
            $streamToken = -join ($tokenBytes | ForEach-Object { $_.ToString("x2") })
            $pidFile = "/tmp/lwt-stream-$streamPort.pid"

            Write-Step "[Full Stream] Streaming $label ($($src.Host):$streamPort -> $($dst.Host))..."
            $cmdJson = ConvertTo-Json -InputObject $srcCmdArgs -Compress
            $cmdB64 = [Convert]::ToBase64String([System.Text.Encoding]::UTF8.GetBytes($cmdJson))

            $serverScript = @'
set -euo pipefail
PORT="__PORT__"
TOKEN="__TOKEN__"
PIDFILE="__PIDFILE__"
CMD_B64="__CMD_B64__"
PYFILE="/tmp/lwt-stream-${PORT}.py"

cat > "$PYFILE" <<'PY'
import base64, http.server, json, socketserver, subprocess, sys, threading

port = int(sys.argv[1])
token = sys.argv[2]
cmd_args = json.loads(base64.b64decode(sys.argv[3]).decode("utf-8"))
err_log = f"/tmp/lwt-stream-{port}.tar.err"

class OneShotHandler(http.server.BaseHTTPRequestHandler):
    protocol_version = "HTTP/1.0"
    def log_message(self, fmt, *args):
        pass
    def do_GET(self):
        if self.path != f"/stream/{token}":
            self.send_response(404)
            self.end_headers()
            return
        self.send_response(200)
        self.send_header("Content-Type", "application/octet-stream")
        self.end_headers()
        with open(err_log, "wb") as errf:
            proc = subprocess.Popen(cmd_args, stdout=subprocess.PIPE, stderr=errf)
            try:
                while True:
                    chunk = proc.stdout.read(262144)
                    if not chunk:
                        break
                    self.wfile.write(chunk)
                self.wfile.flush()
            finally:
                proc.wait()
                threading.Thread(target=self.server.shutdown, daemon=True).start()

class ReuseServer(socketserver.TCPServer):
    allow_reuse_address = True

srv = ReuseServer(("0.0.0.0", port), OneShotHandler)
timer = threading.Timer(1200.0, srv.shutdown)
timer.daemon = True
timer.start()
srv.serve_forever()
srv.server_close()
PY

nohup python3 "$PYFILE" "$PORT" "$TOKEN" "$CMD_B64" </dev/null >/tmp/lwt-stream-${PORT}.log 2>&1 &
echo $! > "$PIDFILE"
for i in $(seq 1 20); do
    if ss -tln | grep -q ":${PORT} "; then
        echo "STREAM_READY port=$PORT pid=$(cat $PIDFILE)"
        exit 0
    fi
    sleep 0.25
done
echo "STREAM_START_FAILED" >&2
cat /tmp/lwt-stream-${PORT}.log >&2 || true
exit 1
'@
            $serverScript = $serverScript.
                Replace("__PORT__", [string]$streamPort).
                Replace("__TOKEN__", $streamToken).
                Replace("__PIDFILE__", $pidFile).
                Replace("__CMD_B64__", $cmdB64)

            try {
                $srvOut = Invoke-NodeScript $src $srcAuth $serverScript
                Write-Host "  $srvOut" -ForegroundColor DarkGray

                $pullCmd = "curl --noproxy '*' -fsS --connect-timeout 15 'http://$($src.Host):$streamPort/stream/$streamToken' | docker exec -i '$dstContainer' tar -xzf - -C '$dstDir'"
                $sw = [System.Diagnostics.Stopwatch]::StartNew()
                Invoke-NodeSsh $dst $dstAuth $pullCmd | Out-Null
                $sw.Stop()
                Write-Ok "Streamed $label in $([math]::Round($sw.Elapsed.TotalSeconds, 1))s."
            } finally {
                try { Invoke-NodeSsh $src $srcAuth "if [ -f '$pidFile' ]; then kill \$(cat '$pidFile') 2>/dev/null || true; rm -f '$pidFile'; fi; rm -f '/tmp/lwt-stream-$streamPort.py' '/tmp/lwt-stream-$streamPort.log' '/tmp/lwt-stream-$streamPort.tar.err'" | Out-Null } catch { }
            }
        }

        $volsListingRaw = Invoke-NodeSsh $src $srcAuth "docker exec $($src.ContainerName) ls -1 /app/data/plugins_data/volumes 2>/dev/null || true"
        $volsListingClean = [regex]::Replace($volsListingRaw, "\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)|\x1b\[[0-9;]*[a-zA-Z]", "")
        $presentSet = @($volsListingClean -split "`r?`n" | ForEach-Object { $_.Trim() } | Where-Object { $_ })
        $existingVols = @($runtimeVolumeNames | Where-Object { $presentSet -contains $_ })
        if ($existingVols.Count -gt 0) {
            $rmPaths = ($existingVols | ForEach-Object { "/app/data/plugins_data/volumes/$_" }) -join " "
            Invoke-NodeSsh $dst $dstAuth "docker exec $($dst.ContainerName) rm -rf $rmPaths" | Out-Null
            $srcVolArgs = @("docker", "exec", $src.ContainerName, "tar", "-I", "gzip -1", "--warning=no-file-changed", "--ignore-failed-read", "-cf", "-", "-C", "/app/data/plugins_data/volumes") + $existingVols
            Invoke-LanTarStream "workbench runtime volumes ($($existingVols -join ', '))" $srcVolArgs $dst.ContainerName "/app/data/plugins_data/volumes"
        }

        if (-not $ExcludeRoot) {
            $srcRootArgs = @("docker", "exec", $src.ContainerName, "tar", "-I", "gzip -1", "--warning=no-file-changed", "--ignore-failed-read", "-cf", "-", "--exclude=./.npm", "--exclude=./.cache", "--exclude=./.ssh", "-C", "/root", ".")
            Invoke-LanTarStream "/root toolchain & agent configs" $srcRootArgs $dst.ContainerName "/root"
        }
    }

    # 4. Restart target container & probe health
    if (-not $NoRestart) {
        Write-Step "4/4 Restarting Node $TargetNode container ($($dst.ContainerName)) and probing health..."
        $restartScript = @'
set -euo pipefail
CONTAINER="__CONTAINER__"
docker restart "$CONTAINER" >/dev/null
for i in $(seq 1 45); do
    if docker exec "$CONTAINER" wget -q --spider http://127.0.0.1:5270/health 2>/dev/null; then
        echo "HEALTH_OK_AT=${i}s"
        exit 0
    fi
    sleep 1
done
echo "HEALTH_TIMEOUT" >&2
exit 1
'@
        $restartScript = $restartScript.Replace("__CONTAINER__", $dst.ContainerName)
        $restartOut = Invoke-NodeScript $dst $dstAuth $restartScript
        Write-Host $restartOut -ForegroundColor DarkGray
        Write-Ok "Node $TargetNode ($($dst.Host):$($dst.WebPort)) is healthy!"
    } else {
        Write-Warn "Skipped container restart (-NoRestart). Restart $($dst.ContainerName) manually to apply changes."
    }

    if (-not $ExcludeAdmin) {
        $srcEnvRaw = [System.IO.File]::ReadAllText($srcEnvPath, [System.Text.Encoding]::UTF8)
        $dstEnvRaw = [System.IO.File]::ReadAllText($dstEnvPath, [System.Text.Encoding]::UTF8)
        $pwMatch = [regex]::Match($srcEnvRaw, '(?m)^WEB_ADMIN_PASSWORD=(.*)$')
        if ($pwMatch.Success) {
            $newPwLine = "WEB_ADMIN_PASSWORD=" + $pwMatch.Groups[1].Value.TrimEnd("`r")
            if ($dstEnvRaw -match '(?m)^WEB_ADMIN_PASSWORD=.*$') {
                $updatedDstEnv = [regex]::Replace($dstEnvRaw, '(?m)^WEB_ADMIN_PASSWORD=.*$', { param($x) $newPwLine })
            } else {
                $eol = if ($dstEnvRaw.Contains("`r`n")) { "`r`n" } else { "`n" }
                $updatedDstEnv = $dstEnvRaw.TrimEnd("`r", "`n") + $eol + $newPwLine + $eol
            }
            if ($updatedDstEnv -ne $dstEnvRaw) {
                [System.IO.File]::WriteAllText($dstEnvPath, $updatedDstEnv, (New-Object System.Text.UTF8Encoding($false)))
                Write-Ok "Updated local $(Split-Path -Leaf $dstEnvPath) WEB_ADMIN_PASSWORD to match Node $SourceNode."
            }
        }
    }

    Write-Step "ProdForDev config sync completed: Node $SourceNode -> Node $TargetNode"
}
finally {
    try { Invoke-NodeSsh $src $srcAuth "rm -f $remoteSrcBundle" | Out-Null } catch { }
    try { Invoke-NodeSsh $dst $dstAuth "rm -f $remoteDstBundle" | Out-Null } catch { }
    foreach ($f in @($localBundle, $srcAuth.KeyPath, $srcAuth.AskPassPath, $dstAuth.KeyPath, $dstAuth.AskPassPath)) {
        if ($f -and (Test-Path -LiteralPath $f)) {
            Remove-Item -LiteralPath $f -Force -ErrorAction SilentlyContinue
        }
    }
}
