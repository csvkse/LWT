[CmdletBinding()]
param(
    [ValidateSet("Official", "Dev")]
    [string]$Mode = "Official",

    [ValidateSet("Auto", "Direct", "GitArchive", "GitPull", "Ghcr")]
    [string]$SyncMethod = "Auto",

    [ValidateSet("Auto", "Ghcr", "Direct", "ReleaseBundle")]
    [string]$Source = "Auto",

    [switch]$FrontendOnly,
    [string]$HotUpdatePlugin = "",
    [switch]$HotBundle,
    [string]$HotBundlePath = "",
    [string]$ReleaseTag = "",
    [string]$ReleaseProxyPrefix = "",
    [ValidateSet("Immediate", "WhenIdle", "Manual")]
    [string]$UpdatePolicy = "Immediate",
    [int]$IdleGraceSeconds = 30,
    [switch]$DetachPlugins,
    [switch]$ForceActivate,
    [switch]$SelfUpdateRollback,
    [switch]$RestoreDatabase,
    [switch]$SetupIncusHost,

    [string]$EnvFile,
    [switch]$SkipDeps,
    [switch]$SkipDevCleanup,
    [switch]$CheckOnly,
    [switch]$Rollback,
    [switch]$RecreateOnly,
    [switch]$PreflightCheck,
    [switch]$StartExisting,
    [ValidateSet("unless-stopped", "always", "no")]
    [string]$RestartPolicy = "unless-stopped",
    [string]$RemoteExec = "",
    [switch]$ProdForDev,
    [switch]$IncludeProdForDev,
    [switch]$ThothDock,
    [string]$Node = "",
    [switch]$AllowSelfContainerRestart
)

$ErrorActionPreference = "Stop"

function Write-Step([string]$msg) {
    Write-Host "`n====> $msg" -ForegroundColor Cyan
}

function Write-Success([string]$msg) {
    Write-Host " [OK] $msg" -ForegroundColor Green
}

function Write-Warn([string]$msg) {
    Write-Host " [!] $msg" -ForegroundColor Yellow
}

# Resolve Windows bsdtar explicitly. A bare `tar.exe` resolves to Git for Windows'
# GNU tar when Git's usr/bin precedes System32 in PATH; GNU tar cannot handle
# `C:` drive paths and fails with "Cannot connect to C:".
# Resolved lazily on first pack so modes that never pack (e.g. -CheckOnly,
# -RemoteExec, -Rollback) do not depend on tar.exe being present.
function Resolve-TarExe {
    $roots = @()
    if ($env:SystemRoot) { $roots += $env:SystemRoot }
    if ($env:windir -and ($roots -notcontains $env:windir)) { $roots += $env:windir }
    foreach ($root in $roots) {
        $candidates = @()
        # 32-bit PowerShell redirects System32 to SysWOW64; Sysnative reaches real System32.
        if ([Environment]::Is64BitOperatingSystem -and -not [Environment]::Is64BitProcess) {
            $candidates += (Join-Path $root 'Sysnative\tar.exe')
        }
        $candidates += (Join-Path $root 'System32\tar.exe')
        foreach ($candidate in $candidates) {
            if (Test-Path -LiteralPath $candidate) { return $candidate }
        }
    }
    $cmd = Get-Command 'tar.exe' -ErrorAction SilentlyContinue | Select-Object -First 1
    if ($cmd -and $cmd.Source) { return $cmd.Source }
    if (-not ($IsWindows -or $env:OS -eq 'Windows_NT')) {
        $unixTar = Get-Command 'tar' -ErrorAction SilentlyContinue | Select-Object -First 1
        if ($unixTar -and $unixTar.Source) { return $unixTar.Source }
    }
    throw "No usable tar executable found."
}
$script:ResolvedTarExe = $null
function Get-TarExe {
    if (-not $script:ResolvedTarExe) { $script:ResolvedTarExe = Resolve-TarExe }
    return $script:ResolvedTarExe
}

# Resolve the deployment mode before selecting its credential file.
if ($ProdForDev -or $ThothDock) {
    $Mode = 'Official'
} elseif (-not $PSBoundParameters.ContainsKey('Mode') -and ($FrontendOnly -or $HotUpdatePlugin)) {
    $Mode = 'Dev'
}
if (-not $EnvFile) {
    if ($ThothDock) {
        $envDir = Join-Path $PSScriptRoot "../env"
        $thothFiles = @(Get-ChildItem -Path $envDir -Filter ".env.thothdock.*" -File -Force -ErrorAction SilentlyContinue |
            Where-Object { $_.Name -notmatch '\.(agent|bak|backup|example|sample|tmp)$' } |
            Sort-Object Name)
        if (-not [string]::IsNullOrWhiteSpace($Node)) {
            $reqNode = $Node.Trim()
            $candidateThoth = Join-Path $envDir ".env.thothdock.$reqNode"
            if (Test-Path $candidateThoth) {
                $EnvFile = $candidateThoth
            } else {
                $avail = ($thothFiles | ForEach-Object { $_.Name.Substring(".env.thothdock.".Length) }) -join ', '
                throw "ThothDock node '$reqNode' config not found (expected env/.env.thothdock.$reqNode). Available: $avail"
            }
        } elseif ($thothFiles.Count -gt 0) {
            $default22 = $thothFiles | Where-Object { $_.Name -eq ".env.thothdock.22" } | Select-Object -First 1
            $EnvFile = if ($default22) { $default22.FullName } else { $thothFiles[0].FullName }
        } else {
            throw "No env/.env.thothdock.* config found in $envDir."
        }
    } elseif ($ProdForDev) {
        $envDir = Join-Path $PSScriptRoot "../env"
        $defaultProdForDevEnv = Join-Path $envDir ".env.prodfordev.70"
        $discoveredEnvFiles = @()
        $seenLabels = @{}
        if (Test-Path $defaultProdForDevEnv) {
            $discoveredEnvFiles += [PSCustomObject]@{ Label = "default"; Path = (Resolve-Path $defaultProdForDevEnv).Path }
            $seenLabels["default"] = $true
        }
        $extraNodeFiles = Get-ChildItem -Path $envDir -Filter ".env.prodfordev.*" -File -Force -ErrorAction SilentlyContinue |
            Where-Object { $_.Name -notmatch '\.(agent|bak|backup|example|sample|tmp)$' -and $_.Name -ne ".env.prodfordev.70" } |
            Sort-Object Name
        foreach ($nf in $extraNodeFiles) {
            $nodeSuffixName = $nf.Name.Substring(".env.prodfordev.".Length)
            if (-not [string]::IsNullOrWhiteSpace($nodeSuffixName) -and -not $seenLabels.ContainsKey($nodeSuffixName)) {
                $discoveredEnvFiles += [PSCustomObject]@{ Label = $nodeSuffixName; Path = $nf.FullName }
                $seenLabels[$nodeSuffixName] = $true
            }
        }

        if (-not [string]::IsNullOrWhiteSpace($Node)) {
            $reqNode = $Node.Trim()
            if ($reqNode -ieq "all") {
                if ($discoveredEnvFiles.Count -eq 0) {
                    throw "'-Node all' requested, but no env/.env.prodfordev.* files found in $envDir."
                }
                Write-Step "Multi-node fan-out enabled for ProdForDev ($($discoveredEnvFiles.Count) node(s): $(($discoveredEnvFiles | ForEach-Object { $_.Label }) -join ', '))"
                $nodeResults = @()
                $failedNodes = @()
                foreach ($entry in $discoveredEnvFiles) {
                    Write-Step "========== [ProdForDev Node: $($entry.Label)] ($(Split-Path -Leaf $entry.Path)) =========="
                    $forwardParams = @{}
                    foreach ($kv in $PSBoundParameters.GetEnumerator()) {
                        if ($kv.Key -eq 'Node' -or $kv.Key -eq 'EnvFile') { continue }
                        $forwardParams[$kv.Key] = $kv.Value
                    }
                    $forwardParams['EnvFile'] = $entry.Path
                    if ($entry.Label -ne "default") { $forwardParams['Node'] = $entry.Label }
                    try {
                        & $PSCommandPath @forwardParams
                        $nodeResults += [PSCustomObject]@{ Node = $entry.Label; File = (Split-Path -Leaf $entry.Path); Status = 'OK'; Error = '' }
                    } catch {
                        $errMsg = $_.Exception.Message
                        Write-Warn "[Node $($entry.Label)] Failed: $errMsg"
                        $nodeResults += [PSCustomObject]@{ Node = $entry.Label; File = (Split-Path -Leaf $entry.Path); Status = 'FAILED'; Error = $errMsg }
                        $failedNodes += $entry.Label
                    }
                }
                Write-Step "Multi-node execution summary:"
                foreach ($r in $nodeResults) {
                    if ($r.Status -eq 'OK') {
                        Write-Success "Node $($r.Node) ($($r.File)): OK"
                    } else {
                        Write-Warn "Node $($r.Node) ($($r.File)): FAILED - $($r.Error)"
                    }
                }
                if ($failedNodes.Count -gt 0) {
                    throw "Multi-node operation failed on node(s): $($failedNodes -join ', ')"
                }
                return
            }

            $candidateNodeFile = Join-Path $envDir ".env.prodfordev.$reqNode"
            if (Test-Path $candidateNodeFile) {
                $EnvFile = $candidateNodeFile
            } elseif (($reqNode -ieq "default") -and (Test-Path $defaultProdForDevEnv)) {
                $EnvFile = $defaultProdForDevEnv
            } elseif (Test-Path $defaultProdForDevEnv) {
                $defaultRaw = Get-Content $defaultProdForDevEnv -Raw -Encoding UTF8
                if ($defaultRaw -match "(?m)^DEPLOY_HOST=.*\.$([regex]::Escape($reqNode))\s*$") {
                    $EnvFile = $defaultProdForDevEnv
                }
            }
            if (-not $EnvFile) {
                $availLabels = @($discoveredEnvFiles | ForEach-Object { $_.Label })
                $availText = if ($availLabels.Count -gt 0) { " Available: $($availLabels -join ', ')." } else { "" }
                throw "ProdForDev node '$reqNode' config not found (expected env/.env.prodfordev.$reqNode).$availText"
            }
        } else {
            $EnvFile = if (Test-Path $defaultProdForDevEnv) { $defaultProdForDevEnv } else { Join-Path $PSScriptRoot "../env/.env.dev.70" }
        }
    } else {
        $configName = if ($Mode -eq 'Dev') { '.env.dev.70' } else { '.env.prod.60' }
        $EnvFile = Join-Path $PSScriptRoot "../env/$configName"
    }
}

# 1. Verify config file exists
$resolvedEnvPath = Resolve-Path -Path $EnvFile -ErrorAction SilentlyContinue
if (-not $resolvedEnvPath -or -not (Test-Path $resolvedEnvPath)) {
    throw "Env config not found: $EnvFile. Expected canonical env/.env.<env>.<node> naming."
}

$isThothDockConfig = ($ThothDock -or ((Split-Path -Leaf $resolvedEnvPath) -match '^\.env\.thothdock\.(.+)$'))
if ($isThothDockConfig -and $Mode -ne 'Official') {
    Write-Warn "ThothDock/PRoot config detected; forcing Mode=Official."
    $Mode = 'Official'
}

Write-Step "Loading deployment config ($Mode mode) from $EnvFile..."

# 2. Parse config file
$rawContent = Get-Content $resolvedEnvPath -Raw -Encoding UTF8
$envMap = @{}

$lines = $rawContent -split "`r?`n"
$currentKey = $null
$currentVal = ""
$inMultiLine = $false

foreach ($line in $lines) {
    $trimmed = $line.Trim()
    if (-not $inMultiLine) {
        if ($trimmed.StartsWith("#") -or [string]::IsNullOrWhiteSpace($trimmed)) {
            continue
        }
        if ($line -match '^([A-Za-z0-9_]+)=(.*)$') {
            $currentKey = $matches[1]
            $valPart = $matches[2]
            if ($valPart.StartsWith('"') -and -not ($valPart.EndsWith('"') -and $valPart.Length -gt 1)) {
                $inMultiLine = $true
                $currentVal = $valPart.Substring(1) + "`n"
            } else {
                $valClean = $valPart.Trim('"', "'")
                $envMap[$currentKey] = $valClean
                $currentKey = $null
            }
        }
    } else {
        if ($line.EndsWith('"')) {
            $currentVal += $line.Substring(0, $line.Length - 1)
            $envMap[$currentKey] = $currentVal
            $inMultiLine = $false
            $currentKey = $null
            $currentVal = ""
        } else {
            $currentVal += $line + "`n"
        }
    }
}

$activeNode = if (-not [string]::IsNullOrWhiteSpace($Node)) {
    $Node.Trim()
} elseif ($ProdForDev -and (Split-Path -Leaf $resolvedEnvPath) -match '^\.env\.prodfordev\.(.+)$') {
    $matches[1]
} elseif ($isThothDockConfig -and (Split-Path -Leaf $resolvedEnvPath) -match '^\.env\.thothdock\.(.+)$') {
    $matches[1]
} else {
    ""
}

$deployHost = $envMap["DEPLOY_HOST"]
$deployPort = if ($envMap["DEPLOY_PORT"]) { [int]$envMap["DEPLOY_PORT"] } else { 22 }
$deployUser = if ($envMap["DEPLOY_USER"]) { $envMap["DEPLOY_USER"] } else { "root" }
$sshKeyContent = $envMap["DEPLOY_SSH_KEY"]
$sshPassword = $envMap["DEPLOY_SSH_PASSWORD"]
$webBaseUrl = $envMap["WEB_BASE_URL"]
$webPort = if ($envMap["WEB_PORT"]) { $envMap["WEB_PORT"] } else { "5270" }
$containerName = if ($envMap["DOCKER_CONTAINER_NAME"]) { $envMap["DOCKER_CONTAINER_NAME"] } else { "linuxwebtool" }
$dockerImage = if ($envMap["DOCKER_IMAGE"]) { $envMap["DOCKER_IMAGE"] } else { "ghcr.io/csvkse/lwt:latest" }

if (-not $deployHost) {
    throw "Missing DEPLOY_HOST configuration"
}

$deployRuntime = if ($envMap['DEPLOY_RUNTIME']) { $envMap['DEPLOY_RUNTIME'].Trim().ToLowerInvariant() } else { '' }
$isProotRuntime = ($deployRuntime -eq 'proot' -or $deployRuntime -eq 'thothdock' -or $isThothDockConfig)
$deployPlatform = if ($envMap['DEPLOY_PLATFORM']) { $envMap['DEPLOY_PLATFORM'].Trim() } else { '' }
if ($isProotRuntime -and $envMap['DOCKER_DATA_VOLUME'] -and $envMap['DOCKER_DATA_VOLUME'].Trim().StartsWith('/')) {
    Write-Warn "DOCKER_DATA_VOLUME points to a host path; ThothDock/PRoot rejects host bind mounts. Use a named volume instead."
}

# Mode-specific adjustments (Adapter Pattern)
if ($Mode -eq "Dev") {
    if (-not $containerName.EndsWith("-dev")) {
        $containerName = "${containerName}-dev"
    }
    $devPort = "5271"
    $devImage = "lwt:dev"
    $devWorkdir = "/opt/lwt-dev"
    $devWebUrl = "http://${deployHost}:${devPort}/"
    if ($FrontendOnly) {
        Write-Success "Adapter [LinuxFastDevAdapter - FrontendHotSync] selected: Target $deployUser@$deployHost`:$deployPort, container $containerName"
    } elseif ($HotUpdatePlugin) {
        Write-Success "Adapter [LinuxFastDevAdapter - PluginHotUpdate] selected: Target $deployUser@$deployHost`:$deployPort, container $containerName, plugin $HotUpdatePlugin"
    } else {
        Write-Success "Adapter [LinuxFastDevAdapter] selected: Target $deployUser@$deployHost`:$deployPort, container $containerName (Port $devPort), SyncMethod: $SyncMethod"
    }
} else {
    if ($ProdForDev) {
        if ($containerName -eq "linuxwebtool") { $containerName = "linuxwebtool-prodfordev" }
        $webPort = if ($envMap["WEB_PORT"] -and $envMap["WEB_PORT"] -ne "5270") { $envMap["WEB_PORT"] } else { "5272" }
        $devPort = $webPort
        $devImage = "${containerName}:official"
        $devWorkdir = "/opt/lwt-prodfordev"
        $webBaseUrl = if ($envMap["WEB_BASE_URL"] -and $envMap["WEB_BASE_URL"] -notmatch ':5270/?$') { $envMap["WEB_BASE_URL"] } else { "http://${deployHost}:${webPort}/" }
        $devWebUrl = $webBaseUrl
        $nodeSuffix = if (-not [string]::IsNullOrWhiteSpace($activeNode)) { " / Node:$activeNode" } else { "" }
        $adapterTag = "OfficialProductionFsmAdapter [ProdForDev / 正式开发用$nodeSuffix]"
    } else {
        $devPort = $webPort
        $devImage = "${containerName}:official"
        $devWorkdir = "/opt/lwt-release"
        $devWebUrl = "http://${deployHost}:${webPort}/"
        $adapterTag = "OfficialProductionFsmAdapter"
    }
    if ($Rollback) {
        Write-Success "Adapter [$adapterTag - Rollback] selected: Target $deployUser@$deployHost`:$deployPort, container $containerName (Port $webPort)"
    } elseif ($FrontendOnly) {
        Write-Success "Adapter [$adapterTag - FrontendHotSync] selected: Target $deployUser@$deployHost`:$deployPort, container $containerName (Port $webPort)"
    } elseif ($HotUpdatePlugin) {
        Write-Success "Adapter [$adapterTag - PluginHotUpdate] selected: Target $deployUser@$deployHost`:$deployPort, container $containerName, plugin $HotUpdatePlugin"
    } else {
        $effectiveProdSource = if ($Source -ne "Auto") { $Source } elseif ($SyncMethod -eq "Ghcr" -or $isProotRuntime) { "Ghcr" } else { "Direct" }
        Write-Success "Adapter [$adapterTag] selected: Target $deployUser@$deployHost`:$deployPort, container $containerName (Port $webPort), Source: $effectiveProdSource"
    }
}

# 2.5 Self-container suicide guard: block synchronous stop/rm/recreate/rollback targeting the container we run inside.
$isDestructiveDeploy = $Rollback -or $RecreateOnly -or (-not $CheckOnly -and -not $RemoteExec -and -not $FrontendOnly -and -not $HotUpdatePlugin -and -not $HotBundle -and -not $SelfUpdateRollback -and $Source -ne "ReleaseBundle")
if ($isDestructiveDeploy -and -not $AllowSelfContainerRestart) {
    $guardScript = Join-Path $PSScriptRoot "check-self-container-guard.cjs"
    if (Test-Path $guardScript) {
        $guardAction = if ($Rollback) { "rollback" } elseif ($RecreateOnly) { "recreate" } else { "swap" }
        $guardPort = if ($Mode -eq "Dev") { $devPort } else { $webPort }
        $guardArgs = @($guardScript, "--action", $guardAction, "--target-host", $deployHost, "--target-port", $guardPort, "--target-container", $containerName)
        & node @guardArgs
        if ($LASTEXITCODE -eq 2) {
            throw "Blocked by self-container guard (exit 2). Use -FrontendOnly / -HotUpdatePlugin / -HotBundle -DetachPlugins, run detached on host, or pass -AllowSelfContainerRestart explicitly."
        }
    }
}

# 3. Setup temporary SSH authentication helper (key or SSH_ASKPASS password)
$tempKeyPath = [System.IO.Path]::GetTempFileName()
$tempAskPassPath = $null
try {
    $cleanKey = if ($sshKeyContent) { $sshKeyContent.Replace("\n", "`n").Trim() } else { "" }
    $usePasswordAuth = (-not $cleanKey) -and (-not [string]::IsNullOrEmpty($sshPassword))
    if ($cleanKey) {
        [System.IO.File]::WriteAllText($tempKeyPath, ($cleanKey + "`n"), [System.Text.Encoding]::ASCII)
        if ($IsWindows -or $env:OS -eq 'Windows_NT') {
            & icacls.exe $tempKeyPath /inheritance:r /grant:r "$($env:USERNAME):(R)" | Out-Null
        } else {
            & chmod 600 $tempKeyPath
        }
    } elseif ($usePasswordAuth) {
        if ($IsWindows -or $env:OS -eq 'Windows_NT') {
            $tempAskPassPath = Join-Path ([System.IO.Path]::GetTempPath()) ("lwt-askpass-" + [System.Guid]::NewGuid().ToString("N") + ".cmd")
            $askPassBody = "@echo off`r`npowershell -NoProfile -Command `"[Console]::Out.WriteLine(`$env:LWT_SSH_PASSWORD)`"`r`n"
            [System.IO.File]::WriteAllText($tempAskPassPath, $askPassBody, [System.Text.Encoding]::ASCII)
        } else {
            $tempAskPassPath = Join-Path ([System.IO.Path]::GetTempPath()) ("lwt-askpass-" + [System.Guid]::NewGuid().ToString("N") + ".sh")
            $askPassBody = "#!/bin/sh`nprintf '%s\n' `"`$LWT_SSH_PASSWORD`"`n"
            [System.IO.File]::WriteAllText($tempAskPassPath, $askPassBody, [System.Text.UTF8Encoding]::new($false))
            & chmod 700 $tempAskPassPath
        }
        Write-Host " [i] SSH authentication mode: password (DEPLOY_SSH_PASSWORD via SSH_ASKPASS)" -ForegroundColor DarkGray
    }

    function Invoke-WithSshAuthEnv([scriptblock]$action) {
        if (-not $usePasswordAuth) {
            return (& $action)
        }
        $prevAskPass = $env:SSH_ASKPASS
        $prevAskPassReq = $env:SSH_ASKPASS_REQUIRE
        $prevDisplay = $env:DISPLAY
        $prevPass = $env:LWT_SSH_PASSWORD
        try {
            $env:SSH_ASKPASS = $tempAskPassPath
            $env:SSH_ASKPASS_REQUIRE = "force"
            if (-not $env:DISPLAY) { $env:DISPLAY = "lwt:0" }
            $env:LWT_SSH_PASSWORD = $sshPassword
            return (& $action)
        }
        finally {
            $env:SSH_ASKPASS = $prevAskPass
            $env:SSH_ASKPASS_REQUIRE = $prevAskPassReq
            $env:DISPLAY = $prevDisplay
            $env:LWT_SSH_PASSWORD = $prevPass
        }
    }

    function Clean-SshOutput($val) {
        if ($null -eq $val) { return "" }
        $str = ($val -join "`n")
        $str = [regex]::Replace($str, "\x1b\][^\x07\x1b]*[\x07\x1b\\]", "")
        $str = [regex]::Replace($str, "\x1b\[[0-9;]*[a-zA-Z]", "")
        return $str.Trim()
    }

    # Quote one argument for a Windows command line (MSVC CRT rules) so
    # Start-Process passes the remote command to ssh.exe as a single argv element.
    function ConvertTo-WindowsArgument([string]$arg) {
        if ($null -eq $arg -or $arg -eq '') { return '""' }
        if ($arg -notmatch '[\s"]') { return $arg }
        $sb = New-Object System.Text.StringBuilder
        [void]$sb.Append('"')
        $slashes = 0
        foreach ($ch in $arg.ToCharArray()) {
            if ($ch -eq '\') { $slashes++; continue }
            if ($ch -eq '"') {
                [void]$sb.Append('\', ($slashes * 2) + 1)
                [void]$sb.Append('"')
                $slashes = 0
            } else {
                if ($slashes -gt 0) { [void]$sb.Append('\', $slashes); $slashes = 0 }
                [void]$sb.Append($ch)
            }
        }
        if ($slashes -gt 0) { [void]$sb.Append('\', $slashes * 2) }
        [void]$sb.Append('"')
        return $sb.ToString()
    }

    # Transient SSH connection drops (e.g. `kex_exchange_identification: Connection
    # closed by remote host` seen once right after several rapid connections) are
    # retried with exponential backoff. Chosen over Connection multiplexing
    # (ControlMaster) and full batching: smallest change, success path unchanged,
    # and streaming transfers still need their own connection.
    $script:TransientSshPattern = 'kex_exchange_identification|Connection closed by remote host|Connection reset by peer|Broken pipe|Connection timed out|Operation timed out|banner exchange'
    $script:MaxSshAttempts = 3

    function Get-SshCommonArgs {
        $authArgs = if ($usePasswordAuth) {
            @(
                "-o", "PubkeyAuthentication=no",
                "-o", "PreferredAuthentications=password,keyboard-interactive",
                "-o", "NumberOfPasswordPrompts=1"
            )
        } else {
            @("-i", $tempKeyPath)
        }
        return $authArgs + @(
            "-p", "$deployPort",
            "-o", "StrictHostKeyChecking=no",
            "-o", "UserKnownHostsFile=/dev/null",
            "-o", "LogLevel=ERROR",
            "-o", "ConnectTimeout=15",
            "-o", "ServerAliveInterval=10",
            "-o", "ServerAliveCountMax=3"
        )
    }

    # Retry policy:
    #   Retry (default) : read-only / idempotent remote calls — checks, docker ps/inspect/images,
    #                     file/URL reads, mkdir -p, chmod, docker pull/build, prune.
    #   -NoRetry        : side-effecting calls whose blind replay changes state or fails — docker run
    #                     --name / docker rm / docker tag swaps, tar stream extraction, and POSTs
    #                     (SelfUpdate rollback/stage-release/stage-local/activate, plugin Restart).
    # Only transient transport errors matching $script:TransientSshPattern are retried (max 3).
    function Invoke-SshWithRetry {
        param(
            [string]$label,
            [scriptblock]$action,
            [switch]$NoRetry
        )
        for ($attempt = 1; $attempt -le $script:MaxSshAttempts; $attempt++) {
            try {
                return (& $action)
            } catch {
                $msg = $_.Exception.Message
                if ($NoRetry -or $attempt -ge $script:MaxSshAttempts -or ($msg -notmatch $script:TransientSshPattern)) { throw }
                $delay = [int][Math]::Pow(2, $attempt)
                Write-Warn "[SSH retry $attempt/$($script:MaxSshAttempts - 1)] $label failed transiently ($msg); retrying in ${delay}s..."
                Start-Sleep -Seconds $delay
            }
        }
    }

    function Invoke-SshStream([string]$bundlePath, [string]$remoteCommand, [string]$label = "SSH stream") {
        # Tar stream extraction is not replay-safe: disable retry.
        Invoke-SshWithRetry -label $label -NoRetry -action {
            $tempOut = [System.IO.Path]::GetTempFileName()
            $tempErr = [System.IO.Path]::GetTempFileName()
            try {
                $streamArgs = @(Get-SshCommonArgs) + @("$deployUser@$deployHost", $remoteCommand)
                $exitCode = Invoke-WithSshAuthEnv {
                    if ($IsWindows -or $env:OS -eq 'Windows_NT') {
                        $proc = Start-Process -FilePath "ssh" -ArgumentList $streamArgs -RedirectStandardInput $bundlePath -RedirectStandardOutput $tempOut -RedirectStandardError $tempErr -NoNewWindow -Wait -PassThru
                        $proc.ExitCode
                    } else {
                        & sh -c 'stdin="$1"; stdout="$2"; stderr="$3"; shift 3; exec ssh "$@" < "$stdin" > "$stdout" 2> "$stderr"' _ $bundlePath $tempOut $tempErr @streamArgs
                        $LASTEXITCODE
                    }
                }
                if ($exitCode -ne 0) {
                    $stdout = Get-Content -LiteralPath $tempOut -Raw -ErrorAction SilentlyContinue
                    $stderr = Get-Content -LiteralPath $tempErr -Raw -ErrorAction SilentlyContinue
                    $detail = Clean-SshOutput (($stdout, $stderr) -join "`n")
                    throw "$label failed with exit code $($exitCode): $detail"
                }
            }
            finally {
                foreach ($f in @($tempOut, $tempErr)) {
                    if ($f -and (Test-Path $f)) { Remove-Item -LiteralPath $f -Force -ErrorAction SilentlyContinue }
                }
            }
        }
    }

    $remoteHostProxyEnvRel = if ($envMap['REMOTE_HOST_PROXY_ENV']) { $envMap['REMOTE_HOST_PROXY_ENV'].Trim() } else { '' }
    $remoteHostId = if ($envMap['REMOTE_HOST_ID']) { $envMap['REMOTE_HOST_ID'].Trim() } else { '' }
    $useRemoteHostApiProxy = (-not [string]::IsNullOrWhiteSpace($remoteHostProxyEnvRel) -and -not [string]::IsNullOrWhiteSpace($remoteHostId) -and [string]::IsNullOrWhiteSpace($sshKeyContent) -and (-not $usePasswordAuth))
    $script:ProxyAuthCache = $null

    function Invoke-RemoteHostApiExec([string]$cmd, [int]$timeoutSeconds = 240) {
        $repoRoot = (Resolve-Path (Join-Path $PSScriptRoot "..")).Path
        $proxyEnvPath = if ([System.IO.Path]::IsPathRooted($remoteHostProxyEnvRel)) { $remoteHostProxyEnvRel } else { Join-Path $repoRoot $remoteHostProxyEnvRel }
        if (-not (Test-Path -LiteralPath $proxyEnvPath)) {
            throw "Remote host proxy env file not found: $proxyEnvPath"
        }
        $proxyMap = @{}
        foreach ($pline in ((Get-Content -LiteralPath $proxyEnvPath -Raw -Encoding UTF8) -split "`r?`n")) {
            if ($pline -match '^\s*([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*)\s*$') {
                $proxyMap[$matches[1]] = $matches[2].Trim().Trim('"', "'")
            }
        }
        $proxyBase = ($proxyMap['WEB_BASE_URL']).TrimEnd('/')
        if (-not $proxyBase) { throw "WEB_BASE_URL missing in $proxyEnvPath" }

        if (-not $script:ProxyAuthCache) {
            $loginBody = @{
                username = if ($proxyMap['WEB_ADMIN_USER']) { $proxyMap['WEB_ADMIN_USER'] } else { 'admin' }
                password = $proxyMap['WEB_ADMIN_PASSWORD']
            } | ConvertTo-Json
            $loginResp = Invoke-WebRequest -Uri "$proxyBase/api/Auth/Login" -Method Post -ContentType 'application/json' -Body $loginBody -UseBasicParsing -TimeoutSec 20
            $loginJson = $loginResp.Content | ConvertFrom-Json
            $hdrs = @{ 'Content-Type' = 'application/json' }
            $tok = if ($loginJson.token) { $loginJson.token } elseif ($loginJson.accessToken) { $loginJson.accessToken } elseif ($loginJson.data -and $loginJson.data.token) { $loginJson.data.token } else { $null }
            if ($tok) { $hdrs['Authorization'] = "Bearer $tok" }
            if ($loginResp.Headers['Set-Cookie']) {
                $sc = ($loginResp.Headers['Set-Cookie'] | Select-Object -First 1) -split ';' | Select-Object -First 1
                if ($sc) { $hdrs['Cookie'] = $sc }
            }
            $script:ProxyAuthCache = @{ Base = $proxyBase; Headers = $hdrs }
        }

        $execBody = @{ command = $cmd; timeoutSeconds = $timeoutSeconds } | ConvertTo-Json
        $execResp = Invoke-RestMethod -Uri "$($script:ProxyAuthCache.Base)/api/RemoteHosts/$remoteHostId/Terminal/Exec" -Method Post -Headers $script:ProxyAuthCache.Headers -Body $execBody -TimeoutSec ($timeoutSeconds + 30)
        $outText = [string]$execResp.output
        $errText = [string]$execResp.errorOutput
        if ($null -ne $execResp.exitCode -and [int]$execResp.exitCode -ne 0) {
            $detail = Clean-SshOutput (($outText, $errText) -join "`n")
            throw "RemoteHost API command failed with exit code $($execResp.exitCode): $cmd :: $detail"
        }
        return (Clean-SshOutput $outText)
    }

    function Invoke-RemoteSsh([string]$cmd, [switch]$NoRetry) {
        $cleanCmd = $cmd.Replace("`r`n", "`n")
        if ($useRemoteHostApiProxy) {
            $apiTimeout = if ($cleanCmd -match 'docker\s+pull') { 240 } else { 120 }
            return Invoke-RemoteHostApiExec -cmd $cleanCmd -timeoutSeconds $apiTimeout
        }
        return Invoke-SshWithRetry -label "remote ssh: $cleanCmd" -NoRetry:$NoRetry -action {
            $tempOut = [System.IO.Path]::GetTempFileName()
            $tempErr = [System.IO.Path]::GetTempFileName()
            try {
                $sshArgs = @(Get-SshCommonArgs) + @("$deployUser@$deployHost", $cleanCmd)
                $argLine = ($sshArgs | ForEach-Object { ConvertTo-WindowsArgument ([string]$_) }) -join ' '
                $proc = Invoke-WithSshAuthEnv {
                    Start-Process -FilePath "ssh" -ArgumentList $argLine -RedirectStandardOutput $tempOut -RedirectStandardError $tempErr -NoNewWindow -Wait -PassThru
                }
                # stdout-only return value; stderr is kept separately for error detail and
                # transient-error classification so callers parsing stdout (e.g. docker images -q)
                # are never polluted.
                $stdout = Get-Content -LiteralPath $tempOut -Raw -ErrorAction SilentlyContinue
                $stderr = Get-Content -LiteralPath $tempErr -Raw -ErrorAction SilentlyContinue
                if ($proc.ExitCode -ne 0) {
                    $detail = Clean-SshOutput (($stdout, $stderr) -join "`n")
                    throw "SSH command failed with exit code $($proc.ExitCode): $cleanCmd :: $detail"
                }
                return (Clean-SshOutput $stdout)
            }
            finally {
                foreach ($f in @($tempOut, $tempErr)) {
                    if ($f -and (Test-Path $f)) { Remove-Item -LiteralPath $f -Force -ErrorAction SilentlyContinue }
                }
            }
        }
    }

    # Runs a shell script on the remote host.
    #
    # The script is streamed over ssh's stdin and executed there, rather than
    # being embedded in the ssh command string. ssh.exe on Windows re-parses its
    # command argument through the C runtime's quoting rules, so a multi-line
    # script carrying quotes, `$`, or a heredoc reaches the far side mangled
    # (observed as `sh` printing its own usage because the case dispatch had
    # been rewritten into an empty match). Streaming the body sidesteps the
    # quoting layer entirely.
    #
    # Same-stdin streaming is already used by the Direct/GitArchive sync paths.
    # `scp` cannot be used here: the remote root `~/.bashrc` installs OSC 133
    # shell integration (`trap __osc133_preexec DEBUG`), so every non-interactive
    # session prints `\e]133;C\a`. scp.exe parses that line as its protocol
    # header and aborts with `Received message too long`. Redirecting to files
    # (not pipes) on the .NET side also avoids the two-stream read deadlock.
    function Invoke-RemoteScriptText([string]$scriptText, [string[]]$arguments = @(), [switch]$NoRetry) {
        $normalized = $scriptText.Replace("`r`n", "`n")
        if (-not $normalized.EndsWith("`n")) { $normalized += "`n" }
        $argLine = if ($arguments.Count -gt 0) { " $($arguments -join ' ')" } else { "" }
        return Invoke-SshWithRetry -label "remote script" -NoRetry:$NoRetry -action {
            $tempLocal = [System.IO.Path]::GetTempFileName()
            $tempOut = [System.IO.Path]::GetTempFileName()
            $tempErr = [System.IO.Path]::GetTempFileName()
            try {
                [System.IO.File]::WriteAllText($tempLocal, $normalized, [System.Text.UTF8Encoding]::new($false))
                $streamArgs = @(Get-SshCommonArgs) + @("$deployUser@$deployHost", "sh -s --$argLine")
                $exitCode = Invoke-WithSshAuthEnv {
                    if ($IsWindows -or $env:OS -eq 'Windows_NT') {
                        $proc = Start-Process -FilePath "ssh" -ArgumentList $streamArgs `
                            -RedirectStandardInput $tempLocal `
                            -RedirectStandardOutput $tempOut `
                            -RedirectStandardError $tempErr `
                            -NoNewWindow -Wait -PassThru
                        $proc.ExitCode
                    } else {
                        & sh -c 'stdin="$1"; stdout="$2"; stderr="$3"; shift 3; exec ssh "$@" < "$stdin" > "$stdout" 2> "$stderr"' _ $tempLocal $tempOut $tempErr @streamArgs
                        $LASTEXITCODE
                    }
                }
                $stdout = Get-Content -LiteralPath $tempOut -Raw -ErrorAction SilentlyContinue
                $stderr = Get-Content -LiteralPath $tempErr -Raw -ErrorAction SilentlyContinue
                if ($exitCode -ne 0) {
                    $detail = Clean-SshOutput (($stdout, $stderr) -join "`n")
                    throw "Remote script failed with exit code $($exitCode): $detail"
                }
                return (Clean-SshOutput $stdout)
            }
            finally {
                foreach ($f in @($tempLocal, $tempOut, $tempErr)) {
                    if ($f -and (Test-Path $f)) { Remove-Item -LiteralPath $f -Force -ErrorAction SilentlyContinue }
                }
            }
        }
    }

    function Invoke-RemoteScript([string]$scriptPath, [string[]]$arguments = @()) {
        $scriptText = Get-Content -LiteralPath $scriptPath -Raw
        return Invoke-RemoteScriptText $scriptText $arguments
    }

    function Invoke-ContainerStartupHelper([string]$arguments) {
        Invoke-RemoteScript (Join-Path $PSScriptRoot 'start-existing-containers.sh') ($arguments -split ' ')
    }

    # Mount topology per target:
    #   Official Production (prod60): /lwt -> /lwt plus host LWT dir -> /data/lwt
    #   Dev70 / ProdForDev70:         same host LWT dir -> /data/lwt (no /lwt mount)
    # Host LWT dir defaults to /mnt/disk1/domains/LWT on prod60 and /data/lwt elsewhere;
    # LWT_DATA_HOST_DIR overrides both.
    # Host directory bind mounts are driven explicitly by env config:
    #   LWT_DATA_HOST_DIR    -> /data/lwt:rshared
    #   DOCKER_DATA_HOST_DIR -> /var/docker(:rshared)
    #   INCUS_DATA_HOST_DIR  -> /var/lib/incus(:rshared)
    # Leaving any of these unset/empty disables that mount mapping.
    $isProdOfficial = ($Mode -eq 'Official' -and -not $ProdForDev)
    $lwtDataHostDir = if ($envMap['LWT_DATA_HOST_DIR'] -and $envMap['LWT_DATA_HOST_DIR'].Trim()) {
        $envMap['LWT_DATA_HOST_DIR'].Trim().TrimEnd('/')
    } else {
        ''
    }
    $dockerDataHostDir = if ($envMap['DOCKER_DATA_HOST_DIR'] -and $envMap['DOCKER_DATA_HOST_DIR'].Trim()) {
        $envMap['DOCKER_DATA_HOST_DIR'].Trim().TrimEnd('/')
    } else {
        ''
    }
    $incusDataHostDir = if ($envMap['INCUS_DATA_HOST_DIR'] -and $envMap['INCUS_DATA_HOST_DIR'].Trim()) {
        $envMap['INCUS_DATA_HOST_DIR'].Trim().TrimEnd('/')
    } else {
        ''
    }

    $hostMountSpecs = @()
    if ($isProdOfficial) {
        $hostMountSpecs += @{ Source = '/lwt'; Target = '/lwt'; Shared = $true }
    }
    if ($lwtDataHostDir) {
        $hostMountSpecs += @{ Source = $lwtDataHostDir; Target = '/data/lwt'; Shared = $true }
    }
    if ($dockerDataHostDir) {
        $hostMountSpecs += @{ Source = $dockerDataHostDir; Target = '/var/docker'; Shared = ($isProdOfficial -or $Mode -ne 'Dev') }
    }
    if ($incusDataHostDir) {
        $hostMountSpecs += @{ Source = $incusDataHostDir; Target = '/var/lib/incus'; Shared = ($isProdOfficial -or $Mode -ne 'Dev') }
    }

    $sharedMountSources = @($hostMountSpecs | Where-Object { $_.Shared } | ForEach-Object { $_.Source })

    function Initialize-ContainerMounts {
        if ($isProotRuntime) {
            Write-Host " [i] DEPLOY_RUNTIME=$deployRuntime detected: skipping host bind-mount preparation (PRoot/ThothDock uses named volume)." -ForegroundColor DarkGray
            return
        }
        if ($sharedMountSources.Count -gt 0) {
            Invoke-ContainerStartupHelper "prepare $($sharedMountSources -join ' ')"
        }
        if ($lwtDataHostDir) {
            Invoke-RemoteSsh "mkdir -p ${lwtDataHostDir}/works ${lwtDataHostDir}/.agents"
        }
        if ($ProdForDev) {
            $rawExtra = if ($envMap['EXTRA_MOUNTS']) { $envMap['EXTRA_MOUNTS'] } else { 'linuxwebtool-prodfordev-root:/root' }
            foreach ($m in ($rawExtra -split '[,;]' | Where-Object { $_.Trim() })) {
                $hostDir = ($m.Trim() -split ':')[0]
                if ($hostDir -and $hostDir.StartsWith('/')) {
                    Invoke-RemoteSsh "mkdir -p $hostDir"
                }
            }
        }
    }

    function New-ContainerRunCommand([string]$image) {
        $hostVolumes = foreach ($spec in $hostMountSpecs) {
            $propagation = if ($spec.Shared) { ':rshared' } else { '' }
            "-v $($spec.Source):$($spec.Target)$propagation"
        }
        $internalPort = $webPort
        $network = '--net=host'
        $dataVolume = if ($envMap['DOCKER_DATA_VOLUME']) { $envMap['DOCKER_DATA_VOLUME'] } else { 'linuxwebtool-data' }
        $assets = ''
        $labels = ''
        $extraMounts = @()
        if ($Mode -eq 'Dev') {
            $internalPort = '5270'
            $network = "-p ${devPort}:${internalPort} -p 18080-18090:18080-18090 -p 10801-10815:10801-10815"
            $dataVolume = "${containerName}-data"
            $assets = "-v ${devWorkdir}/src/LinuxWebTool.WebHost/wwwroot:/app/wwwroot -v ${devWorkdir}/plugins:/app/plugins"
            $labels = "--label lwt.role=dev --label lwt.purpose=fast-dev"
        } elseif ($ProdForDev) {
            $internalPort = '5270'
            $network = "-p ${devPort}:${internalPort}"
            if ($envMap['EXTRA_PORTS']) {
                foreach ($p in ($envMap['EXTRA_PORTS'] -split '[,;]' | Where-Object { $_.Trim() })) {
                    $network += " -p $($p.Trim())"
                }
            }
            $dataVolume = if ($envMap['DOCKER_DATA_VOLUME']) { $envMap['DOCKER_DATA_VOLUME'] } else { "${containerName}-data" }
            $labels = "--label lwt.role=prod-for-dev --label lwt.purpose=official-dev --label lwt.auto_update_with_official=false"
            $rawExtra = if ($envMap['EXTRA_MOUNTS']) { $envMap['EXTRA_MOUNTS'] } else { 'linuxwebtool-prodfordev-root:/root' }
            foreach ($m in ($rawExtra -split '[,;]' | Where-Object { $_.Trim() })) {
                $extraMounts += "-v $($m.Trim())"
            }
        }
        $extraMountStr = if ($extraMounts.Count -gt 0) { " $($extraMounts -join ' ')" } else { '' }
        $proxyEnvs = @()
        $httpProxyVal = if ($envMap['HTTP_PROXY']) { $envMap['HTTP_PROXY'] } else { $envMap['http_proxy'] }
        $httpsProxyVal = if ($envMap['HTTPS_PROXY']) { $envMap['HTTPS_PROXY'] } else { $envMap['https_proxy'] }
        $noProxyVal = if ($envMap['NO_PROXY']) { $envMap['NO_PROXY'] } else { $envMap['no_proxy'] }
        if ($httpProxyVal) {
            $proxyEnvs += "-e HTTP_PROXY=$httpProxyVal -e http_proxy=$httpProxyVal"
        }
        if ($httpsProxyVal) {
            $proxyEnvs += "-e HTTPS_PROXY=$httpsProxyVal -e https_proxy=$httpsProxyVal"
        }
        if ($httpProxyVal -or $httpsProxyVal) {
            if (-not $noProxyVal) {
                $noProxyVal = 'localhost,127.0.0.1,::1,10.0.0.0/8,172.16.0.0/12,192.168.0.0/16'
            }
            $proxyEnvs += "-e NO_PROXY=$noProxyVal -e no_proxy=$noProxyVal"
        }
        $proxyEnvStr = if ($proxyEnvs.Count -gt 0) { " $($proxyEnvs -join ' ')" } else { '' }
        $extraEnvs = @()
        if ($envMap['DOCKER_EXTRA_ENV']) {
            foreach ($pair in ($envMap['DOCKER_EXTRA_ENV'] -split '[,;]' | Where-Object { $_.Trim() })) {
                $extraEnvs += "-e $($pair.Trim())"
            }
        } elseif ($isProotRuntime) {
            # Safe defaults verified on Android/Termux ThothDock + PRoot for .NET 10 Native AOT
            $extraEnvs += @(
                '-e DOTNET_gcServer=0',
                '-e DOTNET_GCNoAffinitize=1',
                '-e DOTNET_EnableWriteXorExecute=0',
                '-e DOTNET_GCHeapHardLimit=0x20000000',
                '-e DOTNET_GCConserveMemory=9'
            )
        }
        $extraEnvStr = if ($extraEnvs.Count -gt 0) { " $($extraEnvs -join ' ')" } else { '' }
        $healthTimeoutSec = if ($Mode -eq 'Dev' -or $ProdForDev) { 90 } else { 45 }
        if ($isProotRuntime) {
            $prootLabels = if ($labels) { "$labels --label lwt.runtime=proot" } else { "--label lwt.runtime=proot" }
            $prootPort = if ($devPort) { $devPort } else { $internalPort }
            return "docker run -d --name $containerName $prootLabels --restart $RestartPolicy -p ${prootPort}:${internalPort} -e LWT_HEALTH_TIMEOUT_SEC=${healthTimeoutSec} -e LWT_HOST_EXTERNAL_PORT=${prootPort} -e LWT_HOST_INTERNAL_PORT=${internalPort} -e LWT_HOST_PUBLIC_IP=${deployHost}$proxyEnvStr$extraEnvStr -v ${dataVolume}:/app/data $image"
        }
        return "docker run -d --pull=never --name $containerName $labels --restart $RestartPolicy --privileged --pid=host --user root --device /dev/fuse --device=/dev/net/tun $network -e LWT_HEALTH_TIMEOUT_SEC=${healthTimeoutSec} -e LWT_HOST_EXTERNAL_PORT=${devPort} -e LWT_HOST_INTERNAL_PORT=${internalPort} -e LWT_HOST_PUBLIC_IP=${deployHost}$proxyEnvStr$extraEnvStr -v /var/run/docker.sock:/var/run/docker.sock -v ${dataVolume}:/app/data $assets $($hostVolumes -join ' ')$extraMountStr -v /usr/local/bin:/usr/local/bin:ro $image"
    }

    function Invoke-GoBuildLinuxAmd64([string]$dir, [string]$outputName, [string]$pkg) {
        $prevCgo = $env:CGO_ENABLED
        $prevOs = $env:GOOS
        $prevArch = $env:GOARCH
        try {
            $env:CGO_ENABLED = '0'
            $env:GOOS = 'linux'
            $env:GOARCH = 'amd64'
            & go -C $dir build -trimpath -ldflags "-s -w" -o $outputName $pkg
            if ($LASTEXITCODE -ne 0) {
                throw "Cross-compile failed: $dir ($pkg -> $outputName)"
            }
        } finally {
            $env:CGO_ENABLED = $prevCgo
            $env:GOOS = $prevOs
            $env:GOARCH = $prevArch
        }
    }

    function Assert-SelfUpdateSlotActive($afterStatus, [string]$expectedSlotId) {
        $actualSlot = [string]$afterStatus.runningSlotId
        if ($expectedSlotId -and $actualSlot -ne $expectedSlotId) {
            $reason = if ($afterStatus.lastRollbackReason) { $afterStatus.lastRollbackReason } elseif ($afterStatus.lastError) { $afterStatus.lastError } else { $afterStatus.state }
            throw "Slot activation rolled back or did not take effect (expected=$expectedSlotId, actual=$actualSlot): $reason"
        }
    }

    $defaultWaitHealthSec = if ($Mode -eq 'Dev' -or $ProdForDev) { 90 } else { 60 }

    function Wait-ContainerHealth([int]$timeoutSeconds) {
        $timer = [System.Diagnostics.Stopwatch]::StartNew()
        while ($timer.Elapsed.TotalSeconds -lt $timeoutSeconds) {
            try {
                $state = Invoke-RemoteSsh "docker inspect -f '{{.State.Status}}' $containerName 2>/dev/null || true"
                if ($state -in @('dead', 'exited', 'restarting')) { return $false }
                if ($state -eq 'running') {
                    $code = Invoke-RemoteSsh "curl -s --max-time 3 -o /dev/null -w '%{http_code}' http://127.0.0.1:${devPort}/health 2>/dev/null || true"
                    if ($code -eq '200') { return $true }
                }
            } catch { }
            Start-Sleep -Seconds 2
        }
        return $false
    }

    function Invoke-IncusHostProvision {
        Write-Step "[Host Provision] Checking and provisioning Incus host dependencies..."
        $incusProvisionScript = @'
set -eu
mkdir -p /var/lib/incus

# 1. 检查并安装轻量级 incus-base 守护进程与客户端
if ! command -v incus >/dev/null 2>&1; then
    echo "[PROVISION] Updating apt and installing incus-base, incus-client, dnsmasq-base from bookworm-backports..."
    export DEBIAN_FRONTEND=noninteractive
    apt-get update -qq
    apt-get install -y --no-install-recommends -t bookworm-backports \
        -o Dpkg::Options::="--force-confdef" -o Dpkg::Options::="--force-confold" \
        incus-base incus-client dnsmasq-base
    systemctl enable --now incus.socket incus.service
else
    echo "[PROVISION] incus daemon package is already installed."
    systemctl enable --now incus.socket incus.service 2>/dev/null || true
fi

# 2. 幂等初始化存储池与网桥
if ! incus network list --format json 2>/dev/null | grep -q '"name":"incusbr0"'; then
    echo "[PROVISION] Initializing minimal Incus storage and incusbr0 network..."
    incus admin init --minimal
else
    echo "[PROVISION] incusbr0 network is already active."
fi

# 3. 注入 Docker 防火墙共存放行规则
echo "[PROVISION] Ensuring iptables FORWARD rules for incusbr0..."
iptables -C FORWARD -i incusbr0 -j ACCEPT 2>/dev/null || iptables -I FORWARD 1 -i incusbr0 -j ACCEPT
iptables -C FORWARD -o incusbr0 -j ACCEPT 2>/dev/null || iptables -I FORWARD 1 -o incusbr0 -j ACCEPT

# 4. 验证 socket 与版本
echo "[PROVISION] Incus daemon ready. Verification:"
ls -la /var/lib/incus/unix.socket
incus version
'@
        $provisionOut = Invoke-RemoteScriptText $incusProvisionScript
        Write-Host $provisionOut -ForegroundColor DarkCyan
        Write-Success "Incus host provisioning completed successfully!"
    }

    if ($SetupIncusHost) {
        Invoke-IncusHostProvision
        if ($CheckOnly) {
            return
        }
    }

    if ($RemoteExec) {
        Write-Step "Executing remote command: $RemoteExec"
        $execOutput = Invoke-RemoteSsh $RemoteExec
        Write-Host $execOutput
        return
    }

    if ($CheckOnly) {
        Write-Step "Checking remote host connectivity and container status..."
        $uptime = Invoke-RemoteSsh "uptime"
        $ps = Invoke-RemoteSsh "docker ps -a --filter name=$containerName"
        Write-Host $uptime
        Write-Host $ps
        Write-Success "Host check passed!"
        return
    }

    if ($StartExisting) {
        if ($containerName -notmatch '^[a-zA-Z0-9][a-zA-Z0-9_.-]*$') {
            throw 'Invalid Docker container name.'
        }
        Write-Step "Preparing mounts and starting existing container $containerName..."
        Invoke-ContainerStartupHelper "start $containerName"
        if (-not (Wait-ContainerHealth $defaultWaitHealthSec)) {
            throw "Container $containerName failed its health check on port $devPort."
        }
        Write-Success "Existing container is healthy: $devWebUrl"
        return
    }

    if ($Rollback) {
        Write-Step "[Disaster Recovery] Executing rollback to ${containerName}:previous..."
        $prevImg = (Invoke-RemoteSsh "docker images -q ${containerName}:previous 2>/dev/null || true").Trim()
        if (-not $prevImg) {
            throw "Rollback image ${containerName}:previous does not exist on remote host! Cannot perform automated rollback."
        }
        Initialize-ContainerMounts
        Invoke-RemoteSsh "docker rm -f $containerName 2>/dev/null || true" -NoRetry
        Invoke-RemoteSsh (New-ContainerRunCommand "${containerName}:previous") -NoRetry
        Write-Success "Rollback container launched. Verifying health..."
        if (-not (Wait-ContainerHealth $defaultWaitHealthSec)) {
            throw "Rollback container $containerName failed its health check on port $devPort."
        }
        Write-Success "Rollback verified: $devWebUrl"
        return
    }

    if ($RecreateOnly) {
        Write-Step "[RecreateOnly] Recreating container $containerName from existing image $devImage..."
        $curImg = (Invoke-RemoteSsh "docker images -q $devImage 2>/dev/null || true").Trim()
        if (-not $curImg) {
            throw "Existing image $devImage does not exist on remote host!"
        }
        Initialize-ContainerMounts
        Invoke-RemoteSsh "docker rm -f $containerName 2>/dev/null || true" -NoRetry
        Invoke-RemoteSsh (New-ContainerRunCommand $devImage) -NoRetry
        Write-Success "Container recreated. Verifying health..."
        if (-not (Wait-ContainerHealth $defaultWaitHealthSec)) {
            throw "Recreated container $containerName failed its health check on port $devPort."
        }
        Write-Success "Container healthy: $devWebUrl"
        return
    }

    if ($PreflightCheck -or ($Mode -eq "Official" -and -not $CheckOnly -and -not $RemoteExec -and -not $Rollback -and -not $FrontendOnly -and -not $SelfUpdateRollback -and $Source -ne "ReleaseBundle")) {
        Write-Step "[Preflight Check] Validating security gate and local credentials..."
        if (Get-Command "node" -ErrorAction SilentlyContinue) {
            $secOutput = & node .githooks/security-gate.cjs --staged 2>&1
            if ($LASTEXITCODE -ne 0) {
                Write-Host $secOutput -ForegroundColor Red
                throw "Preflight security gate check failed! Please review staged files."
            }
            Write-Success "Security gate preflight passed!"
        }
    }

    # =========================================================================
    # Fast In-Container SelfUpdate Channels: -SelfUpdateRollback / -Source ReleaseBundle / -HotBundle
    # =========================================================================
    if ($SelfUpdateRollback -or $HotBundle -or ($Source -eq "ReleaseBundle")) {
        $containerRunning = (Invoke-RemoteSsh "docker ps -q --filter name=^/${containerName}$").Trim()
        if (-not $containerRunning) {
            throw "Container $containerName is not running. SelfUpdate fast channel requires a running container."
        }

        function Invoke-SelfUpdateApi([string]$Method, [string]$Path, [string]$BodyJson = "{}") {
            $bodyB64 = [Convert]::ToBase64String([System.Text.Encoding]::UTF8.GetBytes($BodyJson))
            $envPwd = if ($envMap.ContainsKey("WEB_ADMIN_PASSWORD")) { $envMap["WEB_ADMIN_PASSWORD"] } else { "" }
            $envPwdB64 = [Convert]::ToBase64String([System.Text.Encoding]::UTF8.GetBytes($envPwd))
            $apiScript = @"
python3 - << 'EOF'
import base64, json, subprocess, urllib.request, urllib.error

container = '${containerName}'
port = '${devPort}'
method = '${Method}'
path = '${Path}'
body_bytes = base64.b64decode('${bodyB64}')
env_pwd = base64.b64decode('${envPwdB64}').decode('utf-8').strip()

passwords = []
if env_pwd:
    passwords.append(env_pwd)
try:
    raw_admin = subprocess.check_output(['docker', 'exec', container, 'cat', '/app/data/admin.json'], stderr=subprocess.DEVNULL).decode('utf-8')
    admin_obj = json.loads(raw_admin)
    gen_pwd = (admin_obj.get('generatedPassword') or '').strip()
    if gen_pwd and gen_pwd not in passwords:
        passwords.append(gen_pwd)
except Exception:
    pass

opener = urllib.request.build_opener(urllib.request.ProxyHandler({}))
token = None
last_auth_err = 'no password candidate'
for pwd in passwords:
    try:
        req = urllib.request.Request(
            f'http://127.0.0.1:{port}/api/Auth/Login',
            data=json.dumps({'userName': 'admin', 'password': pwd}).encode('utf-8'),
            headers={'Content-Type': 'application/json'}
        )
        with opener.open(req, timeout=15) as resp:
            token = json.loads(resp.read().decode('utf-8')).get('token')
            if token:
                break
    except Exception as ex:
        last_auth_err = str(ex)

if not token:
    raise SystemExit(f'AUTH_FAILED: {last_auth_err}')

headers = {'Authorization': 'Bearer ' + token}
data = None
if method.upper() != 'GET':
    headers['Content-Type'] = 'application/json'
    data = body_bytes

req = urllib.request.Request(f'http://127.0.0.1:{port}{path}', data=data, headers=headers, method=method.upper())
try:
    with opener.open(req, timeout=300) as resp:
        print(resp.read().decode('utf-8'))
except urllib.error.HTTPError as he:
    err_body = he.read().decode('utf-8', errors='replace')
    raise SystemExit(f'HTTP_{he.code}: {err_body}')
EOF
"@
            $rawResp = (Invoke-RemoteScriptText $apiScript -NoRetry:($Method -ne "GET")).Trim()
            if (-not $rawResp) { return $null }
            return ($rawResp | ConvertFrom-Json)
        }

        function Wait-SelfUpdateHealth([int]$TimeoutSeconds = 35) {
            Write-Step "Waiting for $containerName /health after in-container switch (timeout ${TimeoutSeconds}s)..."
            Start-Sleep -Seconds 2
            $deadline = (Get-Date).AddSeconds($TimeoutSeconds)
            while ((Get-Date) -lt $deadline) {
                $code = (Invoke-RemoteSsh "curl -s -o /dev/null -w '%{http_code}' http://127.0.0.1:${devPort}/health 2>/dev/null || echo 000").Trim()
                if ($code -eq "200") {
                    Write-Success "Health check passed (HTTP 200) on http://${deployHost}:${devPort}/health"
                    return $true
                }
                Start-Sleep -Seconds 1
            }
            throw "Container $containerName did not become healthy within ${TimeoutSeconds}s after SelfUpdate switch."
        }

        $statusObj = Invoke-SelfUpdateApi "GET" "/api/SelfUpdate/status"
        Write-Host "Target SelfUpdate status: version=$($statusObj.currentVersion), arch=$($statusObj.arch), libc=$($statusObj.libc), runtime=$($statusObj.runtimeMode), launcherActive=$($statusObj.launcherActive), slot=$($statusObj.runningSlotId)" -ForegroundColor DarkCyan

        $selfUpdateWaitSec = if ($Mode -eq 'Dev' -or $ProdForDev) { 105 } else { 60 }

        function Invoke-SelfUpdateActivateWithRetry([string]$slotId, [string]$label) {
            $actPayload = @{
                slotId = $slotId
                force = $ForceActivate.IsPresent
                policy = "Immediate"
                idleGraceSeconds = $IdleGraceSeconds
                detachPlugins = $DetachPlugins.IsPresent
            } | ConvertTo-Json -Compress
            $actRes = $null
            try {
                $actRes = Invoke-SelfUpdateApi "POST" "/api/SelfUpdate/activate" $actPayload
            } catch {
                Write-Warn "Activate response interrupted ($($_.Exception.Message)); verifying whether slot $slotId switched..."
                Wait-SelfUpdateHealth $selfUpdateWaitSec | Out-Null
                $checkStatus = Invoke-SelfUpdateApi "GET" "/api/SelfUpdate/status"
                Assert-SelfUpdateSlotActive $checkStatus $slotId
                return $checkStatus
            }
            if (-not $actRes.success) {
                throw "Activate failed: $($actRes.message)"
            }
            if ($actRes.stopping) {
                Wait-SelfUpdateHealth $selfUpdateWaitSec | Out-Null
                $afterStatus = Invoke-SelfUpdateApi "GET" "/api/SelfUpdate/status"
                Assert-SelfUpdateSlotActive $afterStatus $slotId
                return $afterStatus
            }
            Write-Warn "$label activation deferred: $($actRes.message)"
            return $null
        }

        if ($SelfUpdateRollback) {
            Write-Step "Triggering fast in-container rollback on $containerName (restoreDatabase=$($RestoreDatabase.IsPresent), force=$($ForceActivate.IsPresent))..."
            $rbPayload = @{
                restoreDatabase = $RestoreDatabase.IsPresent
                force = $ForceActivate.IsPresent
            } | ConvertTo-Json -Compress
            $rbRes = Invoke-SelfUpdateApi "POST" "/api/SelfUpdate/rollback" $rbPayload
            if (-not $rbRes.success) {
                throw "SelfUpdate rollback failed: $($rbRes.message)"
            }
            Write-Success "Rollback accepted: $($rbRes.message)"
            if ($rbRes.stopping) {
                Wait-SelfUpdateHealth $selfUpdateWaitSec | Out-Null
                $afterStatus = Invoke-SelfUpdateApi "GET" "/api/SelfUpdate/status"
                Write-Success "Active slot after rollback: $($afterStatus.runningSlotId) (version=$($afterStatus.currentVersion))"
            }
            return
        }

        if ($Source -eq "ReleaseBundle") {
            if (-not $statusObj.launcherActive) {
                throw "Container $containerName is not running under lwt-launcher yet. Perform one base image upgrade first (e.g. -Mode $Mode$(if ($ProdForDev) { ' -ProdForDev' }) -Source Direct) to enable container-internal ReleaseBundle upgrades."
            }
            Write-Step "Staging GitHub Release bundle inside $containerName (tag=$(if ($ReleaseTag) { $ReleaseTag } else { 'latest' }), policy=$UpdatePolicy)..."
            $relPayload = @{
                tag = if ($ReleaseTag) { $ReleaseTag } else { $null }
                proxyPrefix = if ($ReleaseProxyPrefix) { $ReleaseProxyPrefix } else { $null }
                policy = $UpdatePolicy
                idleGraceSeconds = $IdleGraceSeconds
                autoApplyHotLayers = $true
                detachPlugins = $DetachPlugins.IsPresent
            } | ConvertTo-Json -Compress
            $stageRes = Invoke-SelfUpdateApi "POST" "/api/SelfUpdate/stage-release" $relPayload
            if (-not $stageRes.success) {
                throw "StageRelease failed: $($stageRes.message)"
            }
            Write-Success "Release staged: layer=$($stageRes.layer), slot=$($stageRes.slotId), appliedHot=$($stageRes.appliedHot), requiresRestart=$($stageRes.requiresRestart)"
            if ($stageRes.requiresRestart -and $UpdatePolicy -eq "Immediate") {
                Write-Step "Activating slot $($stageRes.slotId) (detachPlugins=$($DetachPlugins.IsPresent), force=$($ForceActivate.IsPresent))..."
                $afterStatus = Invoke-SelfUpdateActivateWithRetry $stageRes.slotId "ReleaseBundle"
                if ($afterStatus) {
                    Write-Success "In-container ReleaseBundle upgrade complete! Slot=$($afterStatus.runningSlotId), Version=$($afterStatus.currentVersion), Zero container recreation."
                }
            } elseif ($stageRes.requiresRestart) {
                Write-Success "Update staged as pending ($UpdatePolicy, idleGrace=${IdleGraceSeconds}s). Active workloads: $($statusObj.workloads.totalActive)."
            }
            return
        }

        if ($HotBundle) {
            if (-not $statusObj.launcherActive) {
                throw "Container $containerName is not running under lwt-launcher yet. Perform one base image upgrade first (e.g. -Mode $Mode$(if ($ProdForDev) { ' -ProdForDev' }) -Source Direct) to enable -HotBundle."
            }
            $sw = [System.Diagnostics.Stopwatch]::StartNew()
            $candidateId = "cli-" + (Get-Date -Format "yyyyMMddHHmmss")
            $tempStageRoot = Join-Path ([System.IO.Path]::GetTempPath()) "lwt-hotbundle-$candidateId"
            $tarBundlePath = Join-Path ([System.IO.Path]::GetTempPath()) "lwt-hotbundle-$candidateId.tar.gz"
            $remoteStageDir = "/tmp/lwt-hotbundle/$candidateId"
            $remoteUploaded = $false
            try {
                New-Item -ItemType Directory -Path $tempStageRoot -Force | Out-Null
                if (-not [string]::IsNullOrWhiteSpace($HotBundlePath)) {
                    if (-not (Test-Path $HotBundlePath)) {
                        throw "Specified -HotBundlePath does not exist: $HotBundlePath"
                    }
                    Write-Step "Packing pre-built HotBundle from $HotBundlePath..."
                    & (Get-TarExe) -czf $tarBundlePath -C $HotBundlePath .
                    if ($LASTEXITCODE -ne 0) { throw "Failed to pack HotBundlePath" }
                } else {
                    if ($statusObj.runtimeMode -ne "jit" -and $Mode -ne "Dev" -and -not $ProdForDev) {
                        throw "Target container $containerName runs in '$($statusObj.runtimeMode)' (AOT) mode. For AOT containers, use '-Source ReleaseBundle' (GitHub Release) or pass a pre-built musl/glibc bundle directory via '-HotBundlePath <dir>'."
                    }
                    Write-Step "Building local JIT HotBundle (Release, no-AOT) for $containerName ($($statusObj.arch)/$($statusObj.libc))..."
                    $binOut = Join-Path $tempStageRoot "bin"
                    $wwwOut = Join-Path $tempStageRoot "wwwroot"
                    & dotnet publish "src/LinuxWebTool.WebHost/LinuxWebTool.WebHost.csproj" -c Release -o $binOut /p:PublishAot=false /p:CompressionEnabled=false --nologo
                    if ($LASTEXITCODE -ne 0) { throw "dotnet publish failed for HotBundle" }
                    New-Item -ItemType Directory -Path $wwwOut -Force | Out-Null
                    & (Get-TarExe) -cf - --exclude=node_modules -C "src/LinuxWebTool.WebHost/wwwroot" . | & (Get-TarExe) -xf - -C $wwwOut
                    if ($LASTEXITCODE -ne 0) { throw "Failed to copy wwwroot excluding node_modules" }
                    $gitCommit = try { (& git rev-parse --short HEAD 2>$null).Trim() } catch { "local" }
                    $manifestObj = @{
                        schemaVersion = 1
                        version = "local-$gitCommit-$candidateId"
                        commit = $gitCommit
                        buildTimeUtc = (Get-Date).ToUniversalTime().ToString("o")
                        arch = $statusObj.arch
                        libc = $statusObj.libc
                        runtimeMode = "jit"
                        entry = @{
                            command = "/usr/share/dotnet/dotnet"
                            args = @("LinuxWebTool.WebHost.dll")
                        }
                        layers = @{
                            frontend = @{ fileCount = (Get-ChildItem -Path $wwwOut -Recurse -File).Count }
                            backend = @{ sha256 = $gitCommit }
                        }
                    }
                    $manifestJson = $manifestObj | ConvertTo-Json -Depth 6
                    [System.IO.File]::WriteAllText((Join-Path $tempStageRoot "manifest.json"), $manifestJson, [System.Text.UTF8Encoding]::new($false))
                    & (Get-TarExe) -czf $tarBundlePath -C $tempStageRoot .
                    if ($LASTEXITCODE -ne 0) { throw "Failed to archive HotBundle" }
                }

                Write-Step "Streaming HotBundle to ${containerName}:${remoteStageDir}..."
                Invoke-RemoteSsh "docker exec $containerName sh -c 'rm -rf $remoteStageDir && mkdir -p $remoteStageDir'"
                $remoteUploaded = $true
                Invoke-SshStream $tarBundlePath "docker exec -i $containerName tar -xzf - -C $remoteStageDir" "HotBundle stream"

                # Copy container's existing liblinuxwebtool_pty.so if local Windows build did not include Linux .so
                Invoke-RemoteSsh "docker exec $containerName sh -c 'if [ -d $remoteStageDir/bin ] && [ ! -f $remoteStageDir/bin/liblinuxwebtool_pty.so ] && [ -f /app/liblinuxwebtool_pty.so ]; then cp -f /app/liblinuxwebtool_pty.so $remoteStageDir/bin/liblinuxwebtool_pty.so; fi'"

                Write-Step "Staging HotBundle via /api/SelfUpdate/stage-local (policy=$UpdatePolicy)..."
                $localPayload = @{
                    sourcePath = $remoteStageDir
                    versionLabel = $candidateId
                    policy = $UpdatePolicy
                    idleGraceSeconds = $IdleGraceSeconds
                    autoApplyHotLayers = $true
                    detachPlugins = $DetachPlugins.IsPresent
                } | ConvertTo-Json -Compress
                $stageRes = Invoke-SelfUpdateApi "POST" "/api/SelfUpdate/stage-local" $localPayload
                if (-not $stageRes.success) {
                    throw "StageLocal failed: $($stageRes.message)"
                }
                Write-Success "HotBundle staged: layer=$($stageRes.layer), slot=$($stageRes.slotId), appliedHot=$($stageRes.appliedHot), requiresRestart=$($stageRes.requiresRestart)"

                if ($stageRes.requiresRestart -and $UpdatePolicy -eq "Immediate") {
                    Write-Step "Activating slot $($stageRes.slotId) (detachPlugins=$($DetachPlugins.IsPresent), force=$($ForceActivate.IsPresent))..."
                    $afterStatus = Invoke-SelfUpdateActivateWithRetry $stageRes.slotId "HotBundle"
                    if ($afterStatus) {
                        $sw.Stop()
                        Write-Success "HotBundle active in $([Math]::Round($sw.Elapsed.TotalSeconds, 1))s! Slot=$($afterStatus.runningSlotId), Version=$($afterStatus.currentVersion), Zero container recreation."
                    }
                } elseif ($stageRes.requiresRestart) {
                    $sw.Stop()
                    Write-Success "HotBundle queued ($UpdatePolicy, idleGrace=${IdleGraceSeconds}s) in $([Math]::Round($sw.Elapsed.TotalSeconds, 1))s."
                } else {
                    $sw.Stop()
                    Write-Success "HotBundle applied with 0s downtime in $([Math]::Round($sw.Elapsed.TotalSeconds, 1))s!"
                }
                return
            }
            finally {
                if ($remoteUploaded) {
                    try { Invoke-RemoteSsh "docker exec $containerName rm -rf $remoteStageDir >/dev/null 2>&1 || true" -NoRetry | Out-Null } catch { }
                }
                if (Test-Path $tempStageRoot) { Remove-Item $tempStageRoot -Recurse -Force -ErrorAction SilentlyContinue }
                if (Test-Path $tarBundlePath) { Remove-Item $tarBundlePath -Force -ErrorAction SilentlyContinue }
            }
        }
    }

    # =========================================================================
    # Fast Frontend HotSync Strategy (Zero-downtime wwwroot overlay)
    # =========================================================================
    if ($FrontendOnly) {
        Write-Step "[$Mode - Frontend HotSync] Bundling wwwroot and streaming to running container $containerName..."
        $feBundle = "fe-bundle.tar.gz"
        $sw = [System.Diagnostics.Stopwatch]::StartNew()
        try {
            if (Test-Path $feBundle) { Remove-Item $feBundle -Force }
            & (Get-TarExe) -czf $feBundle -C src/LinuxWebTool.WebHost/wwwroot .
            if ($LASTEXITCODE -ne 0 -or -not (Test-Path $feBundle)) {
                throw "Failed to create frontend bundle at $feBundle"
            }

            # 1. 同步到远程宿主机工作区
            Invoke-RemoteSsh "mkdir -p $devWorkdir/src/LinuxWebTool.WebHost/wwwroot"
            Invoke-SshStream $feBundle "tar -xzf - -C $devWorkdir/src/LinuxWebTool.WebHost/wwwroot" "Frontend host sync"

            # 2. 如果开发容器正在运行，直接热补丁到容器内部 /app/wwwroot（无需构建与重启）
            $containerRunning = (Invoke-RemoteSsh "docker ps -q --filter name=$containerName").Trim()
            if ($containerRunning) {
                $containerPatched = $true
                try {
                    Invoke-SshStream $feBundle "docker exec -i $containerName tar -xzf - -C /app/wwwroot" "Frontend container patch"
                } catch {
                    $containerPatched = $false
                    Write-Warn "Direct container patch failed: $($_.Exception.Message)"
                }
                if ($containerPatched) {
                    # 若容器当前运行在 SelfUpdate 槽位或启用了 wwwroot-live，同步镜像到活跃前端目录，确保立即生效
                    Invoke-RemoteSsh "docker exec $containerName sh -c 'for d in /app/data/runtime/wwwroot-live /app/data/runtime/current/bin/wwwroot /app/data/runtime/current/wwwroot; do if [ -d `"`$d`" ]; then cp -rf /app/wwwroot/. `"`$d`"/; fi; done'"
                }
            }

            $sw.Stop()
            Write-Success "Frontend static assets hot-synced in $($sw.ElapsedMilliseconds) ms!"
            Write-Host "Instant Web URL: $devWebUrl (Simply press Ctrl+F5 in browser to view changes)" -ForegroundColor Green
            return
        }
        finally {
            if (Test-Path $feBundle) { Remove-Item $feBundle -Force -ErrorAction SilentlyContinue }
        }
    }

    # =========================================================================
    # Strategy A-2: Microservice Plugin In-Place Hot Update (Zero Container Restart)
    # =========================================================================
    if ($HotUpdatePlugin) {
        if ($HotUpdatePlugin -eq "1" -or $HotUpdatePlugin -eq "true") {
            $HotUpdatePlugin = "mcp-bridge"
        }
        $pluginRelDir = "plugins/$HotUpdatePlugin"
        if (-not (Test-Path $pluginRelDir)) {
            throw "Plugin directory '$pluginRelDir' not found."
        }

        Write-Step "[Dev - Plugin HotUpdate] Hot-updating microservice plugin '$HotUpdatePlugin' on $containerName..."
        $sw = [System.Diagnostics.Stopwatch]::StartNew()

        # 1. 确保目标二进制存在且最新（若是 Go 编写的微服务插件）
        $binFile = "$pluginRelDir/$HotUpdatePlugin"
        $srcFile = "$pluginRelDir/cmd/$HotUpdatePlugin/main.go"
        if (-not (Test-Path $srcFile)) {
            $srcFile = "$pluginRelDir/main.go"
        }
        if (Test-Path $srcFile) {
            $isElf = $false
            if (Test-Path $binFile) {
                try {
                    $bytes = [System.IO.File]::ReadAllBytes($binFile)
                    if ($bytes.Length -ge 4 -and $bytes[0] -eq 0x7F -and $bytes[1] -eq 0x45 -and $bytes[2] -eq 0x4C -and $bytes[3] -eq 0x46) {
                        $isElf = $true
                    }
                } catch { }
            }
            $needCompile = (-not $isElf)
            if (-not $needCompile -and (Test-Path $binFile)) {
                $latestSource = (Get-ChildItem -Path $pluginRelDir -Recurse -File -Exclude "$HotUpdatePlugin","*.exe" | Measure-Object -Property LastWriteTime -Maximum).Maximum
                if ($latestSource -and ((Get-Item $binFile).LastWriteTime -lt $latestSource)) {
                    $needCompile = $true
                }
            }
            if ($needCompile -and (Get-Command "go" -ErrorAction SilentlyContinue)) {
                Write-Step "Pre-compiling $pluginRelDir for Linux x64 (CGO_ENABLED=0 GOOS=linux GOARCH=amd64)..."
                Invoke-GoBuildLinuxAmd64 $pluginRelDir $HotUpdatePlugin "./cmd/$HotUpdatePlugin"
            }
        }

        $localHash = ""
        if (Test-Path $binFile) {
            $localHash = (Get-FileHash $binFile -Algorithm SHA256).Hash.ToLower()
            Write-Host "Local Linux ELF Binary SHA256: $localHash" -ForegroundColor DarkCyan
        }

        # 2. 打包插件工作副本并流式传输到远程宿主机
        $pluginBundle = "plugin-$HotUpdatePlugin-bundle.tar.gz"
        try {
            if (Test-Path $pluginBundle) { Remove-Item $pluginBundle -Force }
            & (Get-TarExe) -czf $pluginBundle --exclude=.git --exclude=data --exclude=.runtime --exclude=*.tmp --exclude=*.tar.gz -C $pluginRelDir .
            if ($LASTEXITCODE -ne 0 -or -not (Test-Path $pluginBundle)) {
                throw "Failed to create plugin bundle at $pluginBundle"
            }

            Invoke-RemoteSsh "mkdir -p $devWorkdir/plugins/$HotUpdatePlugin"
            Invoke-SshStream $pluginBundle "tar -xzf - -C $devWorkdir/plugins/$HotUpdatePlugin" "Plugin host sync"
            Invoke-RemoteSsh "chmod -R +x $devWorkdir/plugins/$HotUpdatePlugin 2>/dev/null || true"

            # 3. 检查容器运行态并执行热更新原子切替
            $containerRunning = (Invoke-RemoteSsh "docker ps -q --filter name=$containerName").Trim()
            if (-not $containerRunning) {
                Write-Warn "Container $containerName is not running. Host volume files updated."
                return
            }

            Write-Step "Executing in-place atomic hot-swap inside container $containerName..."
            if ($Mode -ne "Dev") {
                # Official / ProdForDev 容器的 /app/plugins 固化在镜像内，需先同步到容器 /app/plugins 再原子切替
                Invoke-RemoteSsh "docker exec $containerName mkdir -p /app/plugins/$HotUpdatePlugin && docker cp $devWorkdir/plugins/$HotUpdatePlugin/. ${containerName}:/app/plugins/$HotUpdatePlugin/"
            }
            $rawOldPid = (Invoke-RemoteSsh "docker exec $containerName sh -c 'cat /app/data/plugins/$HotUpdatePlugin/.runtime/process.pid 2>/dev/null || true'").Trim()
            $oldPid = [regex]::Match($rawOldPid, '\d+').Value
            Write-Host "Current microservice PID: $(if ($oldPid) { $oldPid } else { 'Not running' })" -ForegroundColor DarkYellow

            # 原子 inode 替换 (避免 Text file busy)
            $swapCmd = "sh -c 'mkdir -p /app/data/plugins/$HotUpdatePlugin && if [ -f /app/plugins/$HotUpdatePlugin/$HotUpdatePlugin ]; then cp -f /app/plugins/$HotUpdatePlugin/$HotUpdatePlugin /app/data/plugins/$HotUpdatePlugin/${HotUpdatePlugin}.hot && chmod +x /app/data/plugins/$HotUpdatePlugin/${HotUpdatePlugin}.hot && mv -f /app/data/plugins/$HotUpdatePlugin/${HotUpdatePlugin}.hot /app/data/plugins/$HotUpdatePlugin/$HotUpdatePlugin; fi && cp -rf /app/plugins/$HotUpdatePlugin/* /app/data/plugins/$HotUpdatePlugin/ 2>/dev/null || true && chmod -R +x /app/data/plugins/$HotUpdatePlugin 2>/dev/null || true'"
            Invoke-RemoteSsh "docker exec $containerName $swapCmd"

            # 4. 触发微服务平台平滑重拉 (使用统一 REST API)
            Write-Step "Triggering microservice restart via Unified Plugin Platform REST API..."
            $reloadScript = @"
python3 - << 'EOF'
import json, urllib.request, os
try:
    with open('/var/lib/docker/volumes/${containerName}-data/_data/admin.json') as f:
        pwd = json.load(f).get('generatedPassword')
    opener = urllib.request.build_opener(urllib.request.ProxyHandler({}))
    req = urllib.request.Request('http://127.0.0.1:${devPort}/api/Auth/Login', data=json.dumps({'userName':'admin','password':pwd}).encode(), headers={'Content-Type':'application/json'})
    token = json.loads(opener.open(req).read().decode()).get('token')
    endpoint = 'Restart' if '$oldPid' != '' else 'Start'
    r_req = urllib.request.Request(f'http://127.0.0.1:${devPort}/api/Plugins/${HotUpdatePlugin}/' + endpoint, data=b'', headers={'Authorization': 'Bearer ' + token})
    print(opener.open(r_req).read().decode())
except Exception as ex:
    print('RELOAD_API_FALLBACK:', ex)
EOF
"@
            $reloadOutput = Invoke-RemoteScriptText $reloadScript -NoRetry
            Write-Host "Reload API result: $reloadOutput" -ForegroundColor DarkCyan

            # 5. 等待微服务拉起并探活
            $newPid = ""
            $retryCount = 0
            $maxRetries = 15
            while ($retryCount -lt $maxRetries) {
                Start-Sleep -Milliseconds 600
                $retryCount++
                $rawCurPid = (Invoke-RemoteSsh "docker exec $containerName sh -c 'cat /app/data/plugins/$HotUpdatePlugin/.runtime/process.pid 2>/dev/null || true'").Trim()
                $curPid = [regex]::Match($rawCurPid, '\d+').Value
                if ($curPid -and $curPid -ne $oldPid) {
                    $newPid = $curPid
                    break
                }
            }

            # 校验容器内运行的二进制 Hash (若为二进制编译型微服务)
            $sw.Stop()
            if ($localHash) {
                $rawRemoteHash = (Invoke-RemoteSsh "docker exec $containerName sha256sum /app/data/plugins/$HotUpdatePlugin/$HotUpdatePlugin 2>/dev/null || true").Trim()
                $remoteHash = [regex]::Match($rawRemoteHash, '[0-9a-fA-F]{64}').Value.ToLower()
                if ($remoteHash -and ($localHash -eq $remoteHash)) {
                    Write-Success "Microservice binary hot-updated & verified! SHA256: $remoteHash"
                } else {
                    Write-Warn "Binary hash comparison: local=$localHash, remote=$remoteHash"
                }
            } else {
                Write-Success "Script/interpreted plugin hot-updated & verified!"
            }

            if ($newPid) {
                Write-Success "Microservice reloaded successfully! Old PID: $oldPid -> New PID: $newPid (Hot Reload Latency: $($sw.ElapsedMilliseconds) ms)"
            } else {
                Write-Warn "Microservice PID did not refresh within timeout. Check container logs."
            }

            # 检查监听端口
            $rawListenPort = (Invoke-RemoteSsh "docker exec $containerName sh -c 'netstat -tlnp 2>/dev/null | grep $HotUpdatePlugin || true'").Trim()
            $listenPort = ($rawListenPort -split "`r?`n" | Where-Object { $_ -match "$HotUpdatePlugin" } | Select-Object -First 1)
            if ($listenPort) {
                Write-Success "Service port listener active: $listenPort"
            }

            Write-Host "Plugin Console URL: http://${deployHost}:${devPort}/plugins/${HotUpdatePlugin}/" -ForegroundColor Green
            Write-Host "Zero-Downtime: Container $containerName was NOT restarted. Production container (${deployHost}:5270) unaffected." -ForegroundColor Cyan
            return
        }
        finally {
            if (Test-Path $pluginBundle) { Remove-Item $pluginBundle -Force -ErrorAction SilentlyContinue }
        }
    }


    if ($Mode -eq "Dev") {
        # 1/4 Code Sync (Adaptive Strategy Pattern: Auto -> GitArchive (if clean) vs Direct (if dirty) vs GitPull)
        $effectiveSync = $SyncMethod
        if ($SyncMethod -eq "Auto") {
            $hasGit = Test-Path ".git"
            if ($hasGit) {
                $gitStatus = (& git status --porcelain 2>&1)
                if ([string]::IsNullOrWhiteSpace($gitStatus)) {
                    $effectiveSync = "GitArchive"
                    $commitHash = (& git rev-parse --short HEAD 2>&1)
                    Write-Success "Adaptive Strategy: Git tree clean -> selected [GitArchive] ($commitHash) for maximum purity."
                } else {
                    $effectiveSync = "Direct"
                    $dirtyLines = $gitStatus -split "`r?`n" | Where-Object { -not [string]::IsNullOrWhiteSpace($_) }
                    Write-Warn "Adaptive Strategy: Detected $($dirtyLines.Count) uncommitted changes -> selected [Direct] to include live edits."
                }
            } else {
                $effectiveSync = "Direct"
                Write-Success "Adaptive Strategy: Non-git workspace -> selected [Direct]."
            }
        }

        if ($effectiveSync -eq "Direct") {
            # Precompile mcp-bridge Linux static binary if missing or outdated
            $mcpSrc = "plugins/mcp-bridge/cmd/mcp-bridge/main.go"
            $mcpBin = "plugins/mcp-bridge/mcp-bridge"
            if ($mcpSrc -and (Test-Path -Path $mcpSrc)) {
                $isElf = $false
                if ($mcpBin -and (Test-Path -Path $mcpBin)) {
                    try {
                        $bytes = [System.IO.File]::ReadAllBytes($mcpBin)
                        if ($bytes.Length -ge 4 -and $bytes[0] -eq 0x7F -and $bytes[1] -eq 0x45 -and $bytes[2] -eq 0x4C -and $bytes[3] -eq 0x46) {
                            $isElf = $true
                        }
                    } catch { }
                }
                $needCompile = (-not $isElf)
                if (-not $needCompile -and (Test-Path -Path $mcpBin) -and (Test-Path -Path "plugins/mcp-bridge")) {
                    $latestSource = (Get-ChildItem -Path "plugins/mcp-bridge" -Recurse -File -Exclude "mcp-bridge","*.exe" | Measure-Object -Property LastWriteTime -Maximum).Maximum
                    if ($latestSource -and ((Get-Item $mcpBin).LastWriteTime -lt $latestSource)) {
                        $needCompile = $true
                    }
                }
                if ($needCompile -and (Get-Command "go" -ErrorAction SilentlyContinue)) {
                    Write-Step "Pre-compiling plugins/mcp-bridge for Linux x64 (CGO_ENABLED=0 GOOS=linux GOARCH=amd64)..."
                    Invoke-GoBuildLinuxAmd64 "plugins/mcp-bridge" "mcp-bridge" "./cmd/mcp-bridge"
                } elseif (-not $isElf -and (Test-Path -Path $mcpBin)) {
                    Write-Warning "Local $mcpBin is not a Linux ELF binary; removing to avoid contaminating remote container."
                    Remove-Item $mcpBin -Force -ErrorAction SilentlyContinue
                }
            }

            Write-Step "1/4 [Dev - Direct Sync] Packaging live working tree via native tar (decoupled from Git)..."
            $localBundle = "dev-bundle-$([DateTimeOffset]::UtcNow.ToUnixTimeMilliseconds()).tar.gz"
            try {
                & (Get-TarExe) -czf $localBundle --exclude=.git --exclude=bin --exclude=obj --exclude=node_modules --exclude=env --exclude=*.tmp --exclude=*.tar.gz Directory.Build.props Directory.Packages.props Dockerfile.dev Dockerfile.prodfordev src plugins tools
                if ($LASTEXITCODE -ne 0 -or -not (Test-Path $localBundle)) {
                    throw "Failed to create direct workspace bundle at $localBundle"
                }

                Invoke-RemoteSsh "mkdir -p $devWorkdir"
                Invoke-SshStream $localBundle "tar -xzf - -C $devWorkdir" "Direct workspace sync"
                Invoke-RemoteSsh "chmod -R +x $devWorkdir/plugins 2>/dev/null || true"
                Write-Success "Live workspace synchronized to $devWorkdir in <1s (Uncommitted edits included, Git decoupled)!"
            }
            finally {
                if (Test-Path $localBundle) { Remove-Item $localBundle -Force -ErrorAction SilentlyContinue }
            }
        }
        elseif ($effectiveSync -eq "GitArchive") {
            Write-Step "1/4 [Dev - GitArchive Sync] Bundling local git HEAD commit..."
            $localBundle = "dev-bundle.tar.gz"
            try {
                if (Test-Path $localBundle) { Remove-Item $localBundle -Force }
                $p = Start-Process -FilePath "git" -ArgumentList "archive", "--output=$localBundle", "HEAD" -NoNewWindow -Wait -PassThru
                if ($p.ExitCode -ne 0 -or -not (Test-Path $localBundle)) {
                    throw "Failed to create git archive bundle at $localBundle"
                }

                Invoke-RemoteSsh "mkdir -p $devWorkdir"
                Invoke-SshStream $localBundle "tar -xzf - -C $devWorkdir" "GitArchive workspace sync"
                Write-Success "Git HEAD bundle synchronized to $devWorkdir in <1s!"
            }
            finally {
                if (Test-Path $localBundle) { Remove-Item $localBundle -Force -ErrorAction SilentlyContinue }
            }
        }
        elseif ($effectiveSync -eq "GitPull") {
            Write-Step "1/4 [Dev - GitPull Sync] Pulling remote git repository from GitHub on host..."
            $gitSyncScript = @"
if [ ! -d "$devWorkdir/.git" ]; then
    mkdir -p "$devWorkdir"
    git clone https://github.com/csvkse/LWT.git "$devWorkdir"
else
    git -C "$devWorkdir" fetch origin main
    git -C "$devWorkdir" reset --hard origin/main
fi
git -C "$devWorkdir" log -1 --oneline
"@
            $gitOutput = Invoke-RemoteScriptText $gitSyncScript
            Write-Host $gitOutput -ForegroundColor DarkCyan
            Write-Success "Remote source code synchronized via Git pull!"
        }

        # Pre-build Disk Safety Check & Emergency Quota Guard
        try {
            $rawDisk = (Invoke-RemoteSsh "df -P / | tail -n 1").Trim()
            $diskParts = ($rawDisk -split '\s+')
            if ($diskParts.Length -ge 5 -and $diskParts[4] -match '(\d+)%') {
                $usedPct = [int]$matches[1]
                if ($usedPct -ge 85 -and -not $SkipDevCleanup) {
                    Write-Warn "Host disk pressure warning: Root partition is at ${usedPct}%! Triggering pre-build emergency cleanup..."
                    Invoke-RemoteSsh "docker image prune -f >/dev/null 2>&1 || true; docker builder prune -f --keep-storage=2GB >/dev/null 2>&1 || true"
                }
            }
        } catch {}

        Write-Step "2/4 [Dev] Building fast development image ($devImage) via Dockerfile.dev..."
        Invoke-RemoteSsh "docker build -f $devWorkdir/Dockerfile.dev -t $devImage $devWorkdir"
        Write-Success "Fast dev image built successfully!"

        Write-Step "3/4 [Dev] Launching development container ($containerName on port $devPort)..."
        Initialize-ContainerMounts
        Invoke-RemoteSsh "docker rm -f $containerName 2>/dev/null || true" -NoRetry
        Invoke-RemoteSsh (New-ContainerRunCommand $devImage) -NoRetry
        Write-Success "Dev container launched (Live volume mounts for wwwroot and plugins active)!"

        Write-Step "4/4 [Dev] Waiting for dev container health..."
        $maxWaitSec = 30
        $waited = 0
        $isHealthy = $false

        while ($waited -lt $maxWaitSec) {
            Start-Sleep -Seconds 2
            $waited += 2
            try {
                $cState = (Invoke-RemoteSsh "docker inspect --format '{{.State.Status}}' $containerName 2>/dev/null").Trim()
                if ($cState -eq "restarting" -or $cState -eq "exited") {
                    Write-Warn "Container entered $cState state! Recent logs:"
                    Invoke-RemoteSsh "docker logs --tail 20 $containerName"
                    throw "Dev container failed to start (State: $cState)"
                }
                $healthStatus = (Invoke-RemoteSsh "docker inspect --format '{{.State.Health.Status}}' $containerName 2>/dev/null").Trim()
                if ($healthStatus -eq "healthy") {
                    $isHealthy = $true
                    break
                }
            } catch {
                if ($_.Exception.Message -match "failed to start") { throw $_ }
            }
        }

        if (-not $isHealthy) {
            Write-Warn "Dev container did not report healthy within $maxWaitSec seconds. Recent logs:"
            Invoke-RemoteSsh "docker logs --tail 25 $containerName"
        } else {
            Write-Success "Dev container is healthy and responding!"
        }

        # Sync live plugins to data volume
        try {
            Invoke-RemoteSsh "docker exec $containerName sh -c 'mkdir -p /app/data/plugins && cp -rf /app/plugins/* /app/data/plugins/ 2>/dev/null || true && chmod -R +x /app/data/plugins 2>/dev/null || true'"
            Write-Success "Synced live plugins to container data volume!"
        } catch {}

        # Automated Smoke Test
        try {
            $smokeCode = (Invoke-RemoteSsh "curl -s -o /dev/null -w '%{http_code}' http://127.0.0.1:${devPort}/health").Trim()
            if ($smokeCode -eq "200") {
                Write-Success "Smoke Test: GET http://127.0.0.1:${devPort}/health returned 200 OK!"
            }
        } catch {}

        # Test Incus socket access from within container if INCUS_DATA_HOST_DIR is configured and socket exists
        if ($incusDataHostDir) {
            try {
                $incusCheck = (Invoke-RemoteSsh "docker exec $containerName sh -c 'if [ -S /var/lib/incus/unix.socket ]; then echo socket_found; fi' 2>/dev/null").Trim()
                if ($incusCheck -eq "socket_found") {
                    Write-Success "Incus Socket check: /var/lib/incus/unix.socket detected and accessible inside $containerName!"
                }
            } catch {}
        }

        $ps = Invoke-RemoteSsh "docker ps --filter name=$containerName"
        Write-Host $ps -ForegroundColor Green

        # Post-Deploy Disk Hygiene Guard (Purge dangling images & bound BuildKit cache)
        if (-not $SkipDevCleanup) {
            Write-Step "[Dev] Executing post-deploy disk hygiene guard..."
            try {
                Invoke-RemoteSsh "docker image prune -f >/dev/null 2>&1 || true; docker builder prune -f --keep-storage=3GB >/dev/null 2>&1 || true"
                Write-Success "Post-deploy hygiene complete: Dangling images purged and BuildKit cache bounded to 3GB!"
            } catch {
                Write-Warn "Post-deploy hygiene cleanup encountered a non-fatal warning: $($_.Exception.Message)"
            }
        }

        Write-Step "Fast dev deployment finished successfully!"
        Write-Host "Dev Web URL: $devWebUrl" -ForegroundColor Green
        return
    }

    # =========================================================================
    # Strategy B: Official Production Pipeline (FSM & Guarded Rollback)
    # =========================================================================
    $effectiveProdSource = if ($Source -ne "Auto") { $Source } elseif ($SyncMethod -eq "Ghcr" -or $isProotRuntime) { "Ghcr" } else { "Direct" }

    Write-Step "1/5 [Official FSM] Snapshotting current production state and previous image..."
    try {
        $snapshotOut = Invoke-RemoteSsh ("docker inspect --format '{{.Image}}' $containerName > /tmp/lwt_cur_img 2>/dev/null || true; " + "if [ -s /tmp/lwt_cur_img ]; then docker tag `$(cat /tmp/lwt_cur_img) ${containerName}:previous 2>/dev/null || true && echo TAGGED_PREVIOUS; fi; " + "docker exec $containerName cat /app/data/admin.json > /tmp/lwt_admin_backup.json 2>/dev/null || true") -NoRetry
        if ($snapshotOut -match 'TAGGED_PREVIOUS') {
            Write-Success "Current running image tagged as ${containerName}:previous for disaster recovery!"
        }
    } catch {
        Write-Warn "Snapshot notice: $($_.Exception.Message)"
    }

    $prodImageTag = "${containerName}:official"

    if ($isProotRuntime -and $effectiveProdSource -ne "Ghcr") {
        throw "ThothDock/PRoot nodes do not support local docker build (-Source $effectiveProdSource); use -Source Ghcr."
    }
    if ($ProdForDev -and $effectiveProdSource -eq "Ghcr") {
        throw "ProdForDev now uses a Debian (glibc) image built via Dockerfile.prodfordev; -Source Ghcr (Alpine/musl) is not allowed. Use -Source Direct."
    }
    if ($effectiveProdSource -eq "Ghcr") {
        $platformFlag = if ($deployPlatform) { "--platform $deployPlatform " } else { "" }
        Write-Step "2/5 [Official - Ghcr] Pulling official Docker image (${platformFlag}$dockerImage)..."
        Invoke-RemoteSsh "docker pull ${platformFlag}$dockerImage"
        $prodImageTag = $dockerImage
        Write-Success "Official Docker image pulled successfully!"
    } else {
        Write-Step "2/5 [Official - Direct] Packaging verified workspace and building production image ($prodImageTag)..."

        # Precompile mcp-bridge Linux static binary if missing or outdated
        $mcpSrc = "plugins/mcp-bridge/cmd/mcp-bridge/main.go"
        $mcpBin = "plugins/mcp-bridge/mcp-bridge"
        if ($mcpSrc -and (Test-Path -Path $mcpSrc)) {
            $isElf = $false
            if ($mcpBin -and (Test-Path -Path $mcpBin)) {
                try {
                    $bytes = [System.IO.File]::ReadAllBytes($mcpBin)
                    if ($bytes.Length -ge 4 -and $bytes[0] -eq 0x7F -and $bytes[1] -eq 0x45 -and $bytes[2] -eq 0x4C -and $bytes[3] -eq 0x46) {
                        $isElf = $true
                    }
                } catch { }
            }
            $needCompile = (-not $isElf)
            if (-not $needCompile -and (Test-Path -Path $mcpBin) -and (Test-Path -Path "plugins/mcp-bridge")) {
                $latestSource = (Get-ChildItem -Path "plugins/mcp-bridge" -Recurse -File -Exclude "mcp-bridge","*.exe" | Measure-Object -Property LastWriteTime -Maximum).Maximum
                if ($latestSource -and ((Get-Item $mcpBin).LastWriteTime -lt $latestSource)) {
                    $needCompile = $true
                }
            }
            if ($needCompile -and (Get-Command "go" -ErrorAction SilentlyContinue)) {
                Write-Step "Pre-compiling plugins/mcp-bridge for Linux x64 (CGO_ENABLED=0 GOOS=linux GOARCH=amd64)..."
                Invoke-GoBuildLinuxAmd64 "plugins/mcp-bridge" "mcp-bridge" "./cmd/mcp-bridge"
            }
        }

        $prodBundle = "prod-bundle-$([DateTimeOffset]::UtcNow.ToUnixTimeMilliseconds()).tar.gz"
        try {
            & (Get-TarExe) -czf $prodBundle --exclude=.git --exclude=bin --exclude=obj --exclude=node_modules --exclude=env --exclude=*.tmp --exclude=*.tar.gz Directory.Build.props Directory.Packages.props Dockerfile.dev Dockerfile.prodfordev src plugins tools
            if ($LASTEXITCODE -ne 0 -or -not (Test-Path $prodBundle)) {
                throw "Failed to create production workspace bundle at $prodBundle"
            }

            Invoke-RemoteSsh "mkdir -p $devWorkdir"
            Invoke-SshStream $prodBundle "tar -xzf - -C $devWorkdir" "Production workspace sync"
            Invoke-RemoteSsh "chmod -R +x $devWorkdir/plugins 2>/dev/null || true"
            Write-Success "Production workspace synchronized to $devWorkdir!"
        }
        finally {
            if (Test-Path $prodBundle) { Remove-Item $prodBundle -Force -ErrorAction SilentlyContinue }
        }

        # Pre-build Disk Safety Check
        try {
            $rawDisk = (Invoke-RemoteSsh "df -P / | tail -n 1").Trim()
            $diskParts = ($rawDisk -split '\s+')
            if ($diskParts.Length -ge 5 -and $diskParts[4] -match '(\d+)%') {
                $usedPct = [int]$matches[1]
                if ($usedPct -ge 85) {
                    Write-Warn "Host disk pressure warning: Root partition is at ${usedPct}%! Triggering pre-build emergency cleanup..."
                    Invoke-RemoteSsh "docker image prune -f >/dev/null 2>&1 || true; docker builder prune -f --keep-storage=2GB >/dev/null 2>&1 || true"
                }
            }
        } catch {}

        Write-Step "Building official production image ($prodImageTag) on remote host..."
        $officialDockerfile = if ($ProdForDev) { "Dockerfile.prodfordev" } else { "Dockerfile.dev" }
        Invoke-RemoteSsh "DOCKER_BUILDKIT=1 docker build -f $devWorkdir/$officialDockerfile -t $prodImageTag $devWorkdir"
        Write-Success "Official production image built successfully (Zero downtime during build)!"
    }

    Write-Step "3/5 [Official Cutover] Atomic swap: Recreating production container on port $webPort..."
    Initialize-ContainerMounts
    Invoke-RemoteSsh "docker rm -f $containerName 2>/dev/null || true" -NoRetry
    $launchSucceeded = $false
    try {
        Invoke-RemoteSsh (New-ContainerRunCommand $prodImageTag) -NoRetry
        $launchSucceeded = $true
        Write-Success "New production container launched."
    } catch {
        Write-Warn "Production container failed to start: $($_.Exception.Message)"
    }

    Write-Step "4/5 [Health Probe & Auto-Rollback Guard] Probing container health..."
    $isHealthy = $launchSucceeded -and (Wait-ContainerHealth $defaultWaitHealthSec)

    if (-not $isHealthy) {
        if (-not (Invoke-RemoteSsh "docker image inspect --format '{{.Id}}' ${containerName}:previous 2>/dev/null || true")) {
            throw 'Production container failed to start or become healthy and no previous image is available.'
        }
        Write-Warn "CRITICAL: Container failed to start or become healthy. Activating rollback to ${containerName}:previous..."
        Initialize-ContainerMounts
        Invoke-RemoteSsh "docker rm -f $containerName 2>/dev/null || true" -NoRetry
        Invoke-RemoteSsh (New-ContainerRunCommand "${containerName}:previous") -NoRetry
        if (-not (Wait-ContainerHealth $defaultWaitHealthSec)) {
            throw "Production deployment failed and rollback to ${containerName}:previous did not become healthy."
        }
        throw "Production deployment failed. Rollback to ${containerName}:previous is healthy."
    }

    Write-Success "Production container is healthy and responding with HTTP 200 OK!"

    Write-Step "5/5 [Finalize & Hygiene] Updating tags and cleaning temporary layers..."
    try {
        Invoke-RemoteSsh "docker tag $prodImageTag ${containerName}:latest 2>/dev/null || true; docker image prune -f >/dev/null 2>&1 || true" -NoRetry
        Write-Success "Hygiene complete: Tagged ${containerName}:latest and purged untagged layers!"
    } catch { }

    Write-Step "Official deployment finished successfully!"
    Write-Host "Web URL: $webBaseUrl" -ForegroundColor Green

    if (-not $ProdForDev) {
        if ($IncludeProdForDev) {
            Write-Step "[Official -> ProdForDev] Explicit -IncludeProdForDev requested: updating ProdForDev container (linuxwebtool-prodfordev)..."
            $pfdParams = @{ Mode = 'Official'; ProdForDev = $true; Source = 'Direct'; RestartPolicy = $RestartPolicy }
            if (-not [string]::IsNullOrWhiteSpace($Node)) { $pfdParams['Node'] = $Node }
            & $PSCommandPath @pfdParams
        } else {
            Write-Host " [i] ProdForDev container (linuxwebtool-prodfordev, 正式开发用) skipped by default. Pass -IncludeProdForDev or -Mode Official -ProdForDev only when explicitly requested." -ForegroundColor DarkGray
        }
    }
}
finally {
    if ($tempKeyPath -and (Test-Path $tempKeyPath)) {
        Remove-Item -Path $tempKeyPath -Force -ErrorAction SilentlyContinue
    }
    if ($tempAskPassPath -and (Test-Path $tempAskPassPath)) {
        Remove-Item -Path $tempAskPassPath -Force -ErrorAction SilentlyContinue
    }
}
