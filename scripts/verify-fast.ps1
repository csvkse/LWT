# LinuxWebTool Fast Verification Gate (thin wrapper delegating to scripts/verify-fast.mjs)
param(
    [switch]$SkipFrontend,
    [switch]$SkipDotnet,
    [switch]$GoOnly,
    [switch]$StrictEmbed,
    [switch]$GoRace
)

$ErrorActionPreference = 'Stop'
$root = Resolve-Path (Join-Path $PSScriptRoot "..")
git -C $root config core.hooksPath .githooks

$nodeArgs = @((Join-Path $PSScriptRoot "verify-fast.mjs"))
if ($SkipFrontend) { $nodeArgs += "--skip-frontend" }
if ($SkipDotnet) { $nodeArgs += "--skip-dotnet" }
if ($GoOnly) { $nodeArgs += "--go-only" }
if ($StrictEmbed) { $nodeArgs += "--strict-embed" }
if ($GoRace) { $nodeArgs += "--go-race" }

& node @nodeArgs
if ($LASTEXITCODE -ne 0) {
    throw "Fast verification gate failed (exit $LASTEXITCODE)"
}
