<#
.SYNOPSIS
    LinuxWebTool 核心功能真机/在线自动化验收执行脚本（只测试与记录，不修改业务源码）。
.DESCRIPTION
    参照 MobileTool 声明式验收模式，读取 scripts/acceptance-cases.json，按策略顺序执行：
      - http-probe      : 自动探测 /health、认证、系统状态、插件 API、Ingress 安全边界与前端 ESM 资产
      - container-check : 通过 deploy-remote.ps1 -RemoteExec 核验容器运行态与终端 claude shim
      - ui-guided       : Full / UiOnly 模式下引导人工在桌面/手机真机浏览器完成视觉与交互留证
    执行完毕后在 artifacts/live-acceptance/acceptance-<timestamp>/ 生成脱敏的 report.json 与 report.md。
.EXAMPLE
    powershell -NoProfile -ExecutionPolicy Bypass -File scripts/accept-live.ps1 -DryRun
    powershell -NoProfile -ExecutionPolicy Bypass -File scripts/accept-live.ps1 -Target Dev -Mode AutoOnly
    powershell -NoProfile -ExecutionPolicy Bypass -File scripts/accept-live.ps1 -Target Dev -Mode AutoOnly -CaseFilter "PLG-*"
#>
param(
    [ValidateSet('Dev', 'Official', 'ProdForDev')]
    [string]$Target = 'Dev',
    [ValidateSet('AutoOnly', 'Full', 'UiOnly')]
    [string]$Mode = 'AutoOnly',
    [string]$CaseFilter = '',
    [string]$CasesPath = '',
    [string]$EnvFile = '',
    [string]$Node = '',
    [switch]$NoCleanup,
    [switch]$DryRun
)

$ErrorActionPreference = 'Stop'
$repo = (Resolve-Path -LiteralPath (Join-Path $PSScriptRoot '..')).Path
if ([string]::IsNullOrWhiteSpace($CasesPath)) {
    $CasesPath = Join-Path $PSScriptRoot 'acceptance-cases.json'
}
if (-not (Test-Path -LiteralPath $CasesPath -PathType Leaf)) {
    throw "Acceptance cases file not found: $CasesPath"
}

$manifest = Get-Content -LiteralPath $CasesPath -Raw -Encoding UTF8 | ConvertFrom-Json
if (-not $manifest.cases -or $manifest.cases.Count -eq 0) {
    throw "No cases defined in $CasesPath"
}

# Validate unique case IDs
$seenIds = @{}
foreach ($c in $manifest.cases) {
    if ([string]::IsNullOrWhiteSpace($c.id)) { throw "Case missing 'id' in $CasesPath" }
    if ($seenIds.ContainsKey($c.id)) { throw "Duplicate case id '$($c.id)' in $CasesPath" }
    $seenIds[$c.id] = $true
}

$selectedCases = @()
foreach ($c in $manifest.cases) {
    if ($Mode -eq 'AutoOnly' -and $c.runner -eq 'ui-guided') { continue }
    if ($Mode -eq 'UiOnly' -and $c.runner -ne 'ui-guided') { continue }
    if (-not [string]::IsNullOrWhiteSpace($CaseFilter) -and ($c.id -notlike $CaseFilter)) { continue }
    $selectedCases += $c
}

if ($DryRun) {
    Write-Host "=== LinuxWebTool Live Acceptance (DryRun) ==="
    $nodeInfo = if (-not [string]::IsNullOrWhiteSpace($Node)) { " | Node: $Node" } else { '' }
    Write-Host "Target: $Target$nodeInfo | Mode: $Mode | Cases file: $CasesPath | Selected: $($selectedCases.Count)"
    foreach ($c in $selectedCases) {
        $reqSuffix = if ($c.requiresPlugin) { " [requiresPlugin: $((@($c.requiresPlugin)) -join ',')]" } else { '' }
        if ($c.requiresPath) { $reqSuffix += " [requiresPath: $((@($c.requiresPath)) -join ',')]" }
        Write-Host ("  [{0}] ({1}) {2} - {3}{4}" -f $c.id, $c.runner, $c.module, $c.title, $reqSuffix)
    }
    exit 0
}

# --- Load env/.env.<env>.<node> (fallback to legacy env/.envdev, env/.envprod, env/.envprodfordev[.<Node>]) ---
if ([string]::IsNullOrWhiteSpace($EnvFile)) {
    if ($Target -eq 'ProdForDev' -and -not [string]::IsNullOrWhiteSpace($Node)) {
        $reqNode = $Node.Trim()
        $canonicalPfd = Join-Path $repo "env/.env.prodfordev.70"
        $legacyPfd = Join-Path $repo "env/.envprodfordev"
        $defaultPfd = if (Test-Path -LiteralPath $canonicalPfd -PathType Leaf) { $canonicalPfd } else { $legacyPfd }
        $canonicalNode = Join-Path $repo "env/.env.prodfordev.$reqNode"
        $legacyNode = Join-Path $repo "env/.envprodfordev.$reqNode"
        if (Test-Path -LiteralPath $canonicalNode -PathType Leaf) {
            $EnvFile = $canonicalNode
        } elseif (Test-Path -LiteralPath $legacyNode -PathType Leaf) {
            $EnvFile = $legacyNode
        } elseif (($reqNode -ieq 'default') -and (Test-Path -LiteralPath $defaultPfd -PathType Leaf)) {
            $EnvFile = $defaultPfd
        } elseif ((Test-Path -LiteralPath $defaultPfd -PathType Leaf) -and ((Get-Content -LiteralPath $defaultPfd -Raw -Encoding UTF8) -match "(?m)^DEPLOY_HOST=.*\.$([regex]::Escape($reqNode))\s*$")) {
            $EnvFile = $defaultPfd
        } else {
            throw "Missing ProdForDev node config file: $canonicalNode (or legacy $legacyNode)"
        }
    } else {
        $canonicalName = if ($Target -eq 'Dev') { '.env.dev.70' } elseif ($Target -eq 'ProdForDev') { '.env.prodfordev.70' } else { '.env.prod.60' }
        $legacyName = if ($Target -eq 'Dev') { '.envdev' } elseif ($Target -eq 'ProdForDev') { '.envprodfordev' } else { '.envprod' }
        $canonicalPath = Join-Path $repo "env/$canonicalName"
        $legacyPath = Join-Path $repo "env/$legacyName"
        $EnvFile = if (Test-Path -LiteralPath $canonicalPath -PathType Leaf) { $canonicalPath } else { $legacyPath }
    }
}
if (-not (Test-Path -LiteralPath $EnvFile -PathType Leaf)) {
    throw "Missing environment config file: $EnvFile"
}

$envMap = @{}
foreach ($line in [System.IO.File]::ReadAllLines($EnvFile)) {
    $item = $line.Trim()
    if ($item.Length -eq 0 -or $item.StartsWith('#')) { continue }
    if ($item -notmatch '^[A-Z0-9_]+\s*=') { continue }
    $parts = $item.Split('=', 2)
    if ($parts.Length -eq 2) {
        $k = $parts[0].Trim()
        $v = $parts[1].Trim().Trim('"').Trim("'")
        $envMap[$k] = $v
    }
}

$targetHost = if ($envMap['DEPLOY_HOST']) { $envMap['DEPLOY_HOST'] } elseif ($envMap['SSH_HOST']) { $envMap['SSH_HOST'] } elseif ($envMap['REMOTE_HOST']) { $envMap['REMOTE_HOST'] } else { '' }
if ([string]::IsNullOrWhiteSpace($targetHost)) {
    throw "Missing DEPLOY_HOST / SSH_HOST in $EnvFile"
}
$targetPort = if ($Target -eq 'Dev') {
    if ($envMap['DEV_PORT']) { $envMap['DEV_PORT'] } else { '5271' }
} elseif ($Target -eq 'ProdForDev') {
    if ($envMap['WEB_PORT'] -and $envMap['WEB_PORT'] -ne '5270') { $envMap['WEB_PORT'] } else { '5272' }
} else {
    if ($envMap['WEB_PORT']) { $envMap['WEB_PORT'] } elseif ($envMap['APP_PORT']) { $envMap['APP_PORT'] } else { '5270' }
}
$containerName = if ($Target -eq 'Dev') { 'linuxwebtool-dev' } elseif ($Target -eq 'ProdForDev') { if ($envMap['DOCKER_CONTAINER_NAME']) { $envMap['DOCKER_CONTAINER_NAME'] } else { 'linuxwebtool-prodfordev' } } elseif ($envMap['DOCKER_CONTAINER_NAME']) { $envMap['DOCKER_CONTAINER_NAME'] } else { 'linuxwebtool' }
$adminUser = if ($envMap['WEB_ADMIN_USER']) { $envMap['WEB_ADMIN_USER'] } elseif ($envMap['WEB_ADMIN_USERNAME']) { $envMap['WEB_ADMIN_USERNAME'] } else { 'admin' }
$adminPass = if ($envMap['WEB_ADMIN_PASSWORD']) { $envMap['WEB_ADMIN_PASSWORD'] } else { '' }
$baseUrl = "http://${targetHost}:${targetPort}"

$secretsToScrub = New-Object System.Collections.Generic.List[string]
if (-not [string]::IsNullOrEmpty($adminPass)) { $secretsToScrub.Add($adminPass) }

function Scrub-Text([string]$Text) {
    if ([string]::IsNullOrEmpty($Text)) { return '' }
    $res = $Text
    foreach ($sec in $secretsToScrub) {
        if (-not [string]::IsNullOrEmpty($sec) -and $sec.Length -ge 3) {
            $res = $res.Replace($sec, '[REDACTED]')
        }
    }
    $res = [regex]::Replace($res, 'Bearer\s+[A-Za-z0-9._\-]+', 'Bearer [REDACTED]', 'IgnoreCase')
    $res = [regex]::Replace($res, '([?&](?:lwt_)?token=)[^&\s"]+', '$1[REDACTED]', 'IgnoreCase')
    $res = [regex]::Replace($res, 'eyJ[A-Za-z0-9_\-]+\.eyJ[A-Za-z0-9_\-]+\.[A-Za-z0-9_\-]+', '[JWT_REDACTED]')
    return $res
}

function Invoke-RawHttp {
    param(
        [string]$Method,
        [string]$Url,
        [hashtable]$Headers = @{},
        [object]$Body = $null,
        [int]$TimeoutSec = 15
    )
    $reqParams = @{
        Method          = $Method
        Uri             = $Url
        Headers         = $Headers
        TimeoutSec      = $TimeoutSec
        UseBasicParsing = $true
    }
    if ($null -ne $Body) {
        $reqParams['ContentType'] = 'application/json; charset=utf-8'
        $reqParams['Body'] = ($Body | ConvertTo-Json -Depth 10 -Compress)
    }
    try {
        $resp = Invoke-WebRequest @reqParams
        return [ordered]@{
            statusCode = [int]$resp.StatusCode
            body       = [string]$resp.Content
            error      = $null
        }
    } catch {
        $statusCode = 0
        $respBody = ''
        if ($_.Exception.Response) {
            try { $statusCode = [int]$_.Exception.Response.StatusCode } catch { $statusCode = 0 }
            try {
                $stream = $_.Exception.Response.GetResponseStream()
                if ($stream) {
                    $reader = New-Object System.IO.StreamReader($stream)
                    $respBody = $reader.ReadToEnd()
                    $reader.Close()
                }
            } catch { $respBody = '' }
        }
        return [ordered]@{
            statusCode = $statusCode
            body       = $respBody
            error      = $_.Exception.Message
        }
    }
}

# Pure skip-decision helper: returns reason string when a required plugin is not installed,
# $null when all required plugins are present and installed (Stopped/Error/Crashed still run).
function Get-PluginSkipReason {
    param(
        [object[]]$RequiredPlugins,
        [System.Collections.IDictionary]$PluginStates
    )
    if ($null -eq $RequiredPlugins -or $null -eq $PluginStates) { return $null }
    foreach ($req in $RequiredPlugins) {
        $id = ([string]$req).Trim()
        if ([string]::IsNullOrWhiteSpace($id)) { continue }
        $entry = $PluginStates[$id.ToLowerInvariant()]
        if ($null -eq $entry) { return "plugin $id not installed (absent)" }
        $stateText = ([string]$entry.state).Trim()
        if ($stateText -eq '7' -or $stateText -ieq 'MissingRuntime') {
            return "plugin $id not installed (MissingRuntime)"
        }
    }
    return $null
}

# Acquire admin JWT once if needed by any http-probe case or requiresPlugin case
$jwtToken = ''
$needsPluginList = ($selectedCases | Where-Object { $_.requiresPlugin }).Count -gt 0
$needsAuth = $needsPluginList -or (($selectedCases | Where-Object { $_.runner -eq 'http-probe' }).Count -gt 0)
if ($needsAuth -and -not [string]::IsNullOrWhiteSpace($adminPass)) {
    $loginResp = Invoke-RawHttp -Method 'POST' -Url "$baseUrl/api/Auth/Login" -Body @{ userName = $adminUser; password = $adminPass }
    if ($loginResp.statusCode -eq 200 -and $loginResp.body) {
        try {
            $parsed = $loginResp.body | ConvertFrom-Json
            if ($parsed.token) { $jwtToken = [string]$parsed.token }
            elseif ($parsed.data -and $parsed.data.token) { $jwtToken = [string]$parsed.data.token }
            if ($jwtToken) { $secretsToScrub.Add($jwtToken) }
        } catch { }
    }
}
# Dev container fallback: read Dev volume admin.json locally on remote host to mint JWT without printing password
if ($needsAuth -and [string]::IsNullOrEmpty($jwtToken) -and $Target -eq 'Dev') {
    $deployScriptPre = Join-Path $PSScriptRoot 'deploy-remote.ps1'
    $pyCode = "import json,urllib.request; d=json.load(open('/var/lib/docker/volumes/linuxwebtool-dev-data/_data/admin.json')); pwd=d.get('generatedPassword') or d.get('password',''); op=urllib.request.build_opener(urllib.request.ProxyHandler({})); req=urllib.request.Request('http://127.0.0.1:5271/api/Auth/Login',data=json.dumps({'userName':d.get('userName','admin'),'password':pwd}).encode(),headers={'Content-Type':'application/json'}); r=json.loads(op.open(req,timeout=10).read().decode()); print(r.get('token') or (r.get('data') or {}).get('token',''))"
    $b64Py = [Convert]::ToBase64String([System.Text.Encoding]::UTF8.GetBytes($pyCode))
    $remoteLoginCmd = "echo $b64Py | base64 -d | python3"
    try {
        $rawJwt = (& powershell -NoProfile -ExecutionPolicy Bypass -File $deployScriptPre -Mode Dev -RemoteExec $remoteLoginCmd 2>$null | Out-String)
        $jwtMatch = [regex]::Match($rawJwt, 'eyJ[A-Za-z0-9_\-]+\.eyJ[A-Za-z0-9_\-]+\.[A-Za-z0-9_\-]+')
        if ($jwtMatch.Success) {
            $jwtToken = $jwtMatch.Value
            $secretsToScrub.Add($jwtToken)
        }
    } catch { }
}

# Fetch plugin list once per run (cached) when any selected case declares requiresPlugin.
# On fetch failure pluginStates stays $null and cases run normally (never mask real failures).
$pluginStates = $null
if ($needsPluginList -and -not [string]::IsNullOrEmpty($jwtToken)) {
    $plResp = Invoke-RawHttp -Method 'GET' -Url "$baseUrl/api/Plugins" -Headers @{ Authorization = "Bearer $jwtToken" }
    if ($plResp.statusCode -eq 200 -and $plResp.body) {
        try {
            $parsedPl = $plResp.body | ConvertFrom-Json
            if (-not ($parsedPl -is [System.Array]) -and $parsedPl.PSObject.Properties.Name -contains 'data' -and $null -ne $parsedPl.data) {
                $parsedPl = $parsedPl.data
            }
            $map = @{}
            foreach ($p in @($parsedPl)) {
                if ($null -eq $p -or [string]::IsNullOrWhiteSpace([string]$p.id)) { continue }
                $map[([string]$p.id).ToLowerInvariant()] = @{ state = $p.state }
            }
            $pluginStates = $map
        } catch { $pluginStates = $null }
    }
}

$runStamp = Get-Date -Format 'yyyyMMdd-HHmmss'
$runDir = Join-Path $repo "artifacts/live-acceptance/acceptance-$runStamp"
New-Item -ItemType Directory -Path $runDir -Force | Out-Null

Write-Host "=== LinuxWebTool Live Acceptance ==="
Write-Host "Target: $Target ($baseUrl, container=$containerName) | Mode: $Mode | Cases: $($selectedCases.Count)"

$results = New-Object System.Collections.Generic.List[object]
$deployScript = Join-Path $PSScriptRoot 'deploy-remote.ps1'
$deployShell = if (Get-Command pwsh -ErrorAction SilentlyContinue) { 'pwsh' } else { 'powershell' }

foreach ($c in $selectedCases) {
    $caseSw = [System.Diagnostics.Stopwatch]::StartNew()
    $stepResults = New-Object System.Collections.Generic.List[object]
    $casePassed = $true
    $caseStatus = 'PASS'

    Write-Host ("`n[{0}] {1} ({2})" -f $c.id, $c.title, $c.runner)

    $skipReason = $null
    $skipStepName = 'requiresPlugin'
    if ($c.requiresPlugin -and $null -ne $pluginStates) {
        $skipReason = Get-PluginSkipReason -RequiredPlugins @($c.requiresPlugin) -PluginStates $pluginStates
    }
    # Generalized container-installed precondition: when the target path (or the
    # same-named CLI on PATH) is absent inside the container, the case is SKIPped
    # (e.g. claude CLI not installed because no plugin/installer published it).
    # When present, the case still runs and FAILs on any misconfiguration.
    if (-not $skipReason -and $c.requiresPath) {
        $reqPaths = @(@($c.requiresPath) | ForEach-Object { ([string]$_).Trim() } | Where-Object { $_ })
        $probeParts = foreach ($p in $reqPaths) {
            $leaf = ($p -split '/')[-1]
            "test -e '$p' || command -v '$leaf' >/dev/null 2>&1"
        }
        if ($probeParts.Count -gt 0) {
            $skipStepName = 'requiresPath'
            $probeCmd = "docker exec $containerName sh -c `"$($probeParts -join ' || ')`""
            $probeModeArgs = if ($Target -eq 'ProdForDev') { @('-Mode', 'Official', '-ProdForDev') } else { @('-Mode', $Target) }
            (& $deployShell -NoProfile -ExecutionPolicy Bypass -File $deployScript @probeModeArgs -EnvFile $EnvFile -RemoteExec $probeCmd 2>&1 | Out-Null)
            if ($LASTEXITCODE -ne 0) {
                $skipReason = "container path/CLI not installed: $($reqPaths -join ', ')"
            }
        }
    }
    if ($skipReason) {
        $caseStatus = 'SKIP'
        Write-Host ("  - [SKIP] {0}" -f $skipReason)
        $stepResults.Add([ordered]@{ name = $skipStepName; ok = $true; detail = $skipReason })
    } else {
    try {
        if ($c.runner -eq 'http-probe') {
            foreach ($s in $c.steps) {
                $hdrs = @{}
                if ($s.auth -eq $true) {
                    if ([string]::IsNullOrEmpty($jwtToken)) {
                        throw "Missing admin JWT (check WEB_ADMIN_PASSWORD in $EnvFile or /api/Auth/Login)"
                    }
                    $hdrs['Authorization'] = "Bearer $jwtToken"
                }
                if ($s.headers) {
                    foreach ($prop in $s.headers.PSObject.Properties) {
                        $hdrs[$prop.Name] = [string]$prop.Value
                    }
                }
                $url = "$baseUrl$($s.path)"
                $res = Invoke-RawHttp -Method $s.method -Url $url -Headers $hdrs -Body $s.body
                $ok = $true
                $reasons = New-Object System.Collections.Generic.List[string]

                if ($null -ne $s.expectStatus -and $res.statusCode -ne [int]$s.expectStatus) {
                    $ok = $false
                    $reasons.Add("expected HTTP $($s.expectStatus), got $($res.statusCode)")
                }
                if ($s.expectContains -and ($res.body -notlike "*$($s.expectContains)*")) {
                    $ok = $false
                    $reasons.Add("response missing '$($s.expectContains)'")
                }
                if ($s.expectContainsAll) {
                    foreach ($needle in $s.expectContainsAll) {
                        if ($res.body -notlike "*$needle*") {
                            $ok = $false
                            $reasons.Add("response missing '$needle'")
                        }
                    }
                }
                if ($s.expectNotContains -and ($res.body -like "*$($s.expectNotContains)*")) {
                    $ok = $false
                    $reasons.Add("response unexpectedly contains '$($s.expectNotContains)'")
                }
                if ($s.expectContainsAny) {
                    $matchedAny = $false
                    foreach ($needle in $s.expectContainsAny) {
                        if ($res.body -like "*$needle*") { $matchedAny = $true; break }
                    }
                    if (-not $matchedAny) {
                        $ok = $false
                        $reasons.Add("response missing any of: $($s.expectContainsAny -join ', ')")
                    }
                }

                if (-not $ok) { $casePassed = $false }
                $detail = if ($ok) { "HTTP $($res.statusCode)" } else { ($reasons -join '; ') }
                $mark = if ($ok) { 'PASS' } else { 'FAIL' }
                Write-Host ("  - [{0}] {1} -> {2}" -f $mark, $s.name, (Scrub-Text $detail))
                $stepResults.Add([ordered]@{
                    name       = $s.name
                    ok         = $ok
                    statusCode = $res.statusCode
                    detail     = Scrub-Text $detail
                })
            }

            if (-not $NoCleanup -and $c.cleanup -and $c.cleanup.Count -gt 0) {
                foreach ($cl in $c.cleanup) {
                    $hdrs = @{}
                    if ($cl.auth -eq $true -and $jwtToken) { $hdrs['Authorization'] = "Bearer $jwtToken" }
                    $clRes = Invoke-RawHttp -Method $cl.method -Url "$baseUrl$($cl.path)" -Headers $hdrs -Body $cl.body
                    Write-Host ("  - [CLEANUP] {0} -> HTTP {1}" -f $cl.name, $clRes.statusCode)
                }
            }
        }
        elseif ($c.runner -eq 'container-check') {
            foreach ($s in $c.steps) {
                $cmdStr = ([string]$s.command).Replace('{{CONTAINER}}', $containerName)
                $deployModeArgs = if ($Target -eq 'ProdForDev') { @('-Mode', 'Official', '-ProdForDev') } else { @('-Mode', $Target) }
                $rawOut = (& $deployShell -NoProfile -ExecutionPolicy Bypass -File $deployScript @deployModeArgs -EnvFile $EnvFile -RemoteExec $cmdStr 2>&1 | Out-String)
                $exitCode = $LASTEXITCODE
                $cleanOut = (($rawOut -split "`r?`n" | Where-Object { $_ -and $_ -notmatch '^\s*====>' -and $_ -notmatch '^\s*\[OK\]' -and $_ -notmatch 'Executing remote command:' }) -join "`n")
                $ok = ($exitCode -eq 0)
                $reasons = New-Object System.Collections.Generic.List[string]
                if (-not $ok) { $reasons.Add("exit=$exitCode") }
                if ($s.expectContains -and ($cleanOut -notlike "*$($s.expectContains)*")) {
                    $ok = $false
                    $reasons.Add("output missing '$($s.expectContains)'")
                }
                if ($s.expectContainsAny) {
                    $matchedAny = $false
                    foreach ($needle in $s.expectContainsAny) {
                        if ($cleanOut -like "*$needle*") { $matchedAny = $true; break }
                    }
                    if (-not $matchedAny) {
                        $ok = $false
                        $reasons.Add("output missing any of: $($s.expectContainsAny -join ', ')")
                    }
                }
                if (-not $ok) { $casePassed = $false }
                $snippet = (($cleanOut -split "`r?`n" | Where-Object { $_ } | Select-Object -Last 2) -join ' | ')
                $detail = if ($ok) { Scrub-Text $snippet } else { ($reasons -join '; ') }
                $mark = if ($ok) { 'PASS' } else { 'FAIL' }
                Write-Host ("  - [{0}] {1} -> {2}" -f $mark, $s.name, $detail)
                $stepResults.Add([ordered]@{
                    name   = $s.name
                    ok     = $ok
                    detail = $detail
                })
            }
        }
        elseif ($c.runner -eq 'ui-guided') {
            Write-Host "  请按以下步骤在真机/浏览器中验证："
            $idx = 1
            foreach ($inst in $c.instructions) {
                Write-Host ("    {0}. {1}" -f $idx, $inst)
                $idx++
            }
            $ans = Read-Host "  结果 (p=通过 / f=失败 / s=跳过)"
            if ($ans -eq 'f' -or $ans -eq 'F') {
                $casePassed = $false
                $caseStatus = 'FAIL'
            } elseif ($ans -eq 's' -or $ans -eq 'S') {
                $caseStatus = 'SKIP'
            }
            $stepResults.Add([ordered]@{ name = '人工引导核验'; ok = $casePassed; detail = "result=$caseStatus" })
        }
    } catch {
        $casePassed = $false
        $errMsg = Scrub-Text $_.Exception.Message
        Write-Host ("  - [ERROR] {0}" -f $errMsg)
        $stepResults.Add([ordered]@{ name = 'exception'; ok = $false; detail = $errMsg })
    }
    }

    $caseSw.Stop()
    if (-not $casePassed -and $caseStatus -ne 'SKIP') { $caseStatus = 'FAIL' }
    $results.Add([ordered]@{
        id         = $c.id
        module     = $c.module
        title      = $c.title
        runner     = $c.runner
        status     = $caseStatus
        durationMs = [int]$caseSw.ElapsedMilliseconds
        steps      = $stepResults
    })
}

$passCount = @($results | Where-Object { $_.status -eq 'PASS' }).Count
$failCount = @($results | Where-Object { $_.status -eq 'FAIL' }).Count
$skipCount = @($results | Where-Object { $_.status -eq 'SKIP' }).Count

$reportObj = [ordered]@{
    schema      = 'lwt.acceptance.report.v1'
    generatedAt = (Get-Date).ToString('o')
    target      = $Target
    mode        = $Mode
    container   = $containerName
    summary     = [ordered]@{
        total  = $results.Count
        passed = $passCount
        failed = $failCount
        skipped = $skipCount
    }
    cases       = $results
}

$utf8NoBom = New-Object System.Text.UTF8Encoding($false)
$jsonPath = Join-Path $runDir 'report.json'
$mdPath = Join-Path $runDir 'report.md'
[System.IO.File]::WriteAllText($jsonPath, (Scrub-Text ($reportObj | ConvertTo-Json -Depth 10)), $utf8NoBom)

$md = New-Object System.Text.StringBuilder
[void]$md.AppendLine("# LinuxWebTool 真机/在线自动化验收报告")
[void]$md.AppendLine("")
[void]$md.AppendLine("- **时间**：$($reportObj.generatedAt)")
[void]$md.AppendLine("- **目标**：$Target (`$containerName`) | **模式**：$Mode")
[void]$md.AppendLine("- **汇总**：总计 $($results.Count) | 通过 **$passCount** | 失败 **$failCount** | 跳过 **$skipCount**")
[void]$md.AppendLine("")
if ($failCount -gt 0) {
    [void]$md.AppendLine("## 待修复问题与阻塞清单")
    foreach ($r in ($results | Where-Object { $_.status -eq 'FAIL' })) {
        $badSteps = ($r.steps | Where-Object { -not $_.ok } | ForEach-Object { "$($_.name): $($_.detail)" }) -join '; '
        [void]$md.AppendLine("- **$($r.id)** ($($r.module)): $badSteps")
    }
    [void]$md.AppendLine("")
}
[void]$md.AppendLine("## 用例明细")
[void]$md.AppendLine("| Case | 模块 | Runner | 状态 | 耗时(ms) | 标题 | 说明 |")
[void]$md.AppendLine("| :--- | :--- | :--- | :---: | ---: | :--- | :--- |")
foreach ($r in $results) {
    $firstStep = $r.steps | Select-Object -First 1
    $note = if ($r.status -eq 'SKIP' -and $firstStep) { [string]$firstStep.detail } else { '' }
    [void]$md.AppendLine("| $($r.id) | $($r.module) | $($r.runner) | $($r.status) | $($r.durationMs) | $($r.title) | $note |")
}
[System.IO.File]::WriteAllText($mdPath, (Scrub-Text $md.ToString()), $utf8NoBom)

Write-Host "`n=== Acceptance Summary ==="
Write-Host "Total: $($results.Count) | PASS: $passCount | FAIL: $failCount | SKIP: $skipCount"
Write-Host "Report: $mdPath"

if ($failCount -gt 0) { exit 1 }
exit 0
