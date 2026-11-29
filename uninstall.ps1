[CmdletBinding()]
param(
    [switch]$PurgeData,
    [string]$BinDir = $env:DUO_BIN_DIR
)

$ErrorActionPreference = "Stop"

$HomeDir = if ($env:DUO_HOME) { $env:DUO_HOME } elseif ($env:USERPROFILE) { $env:USERPROFILE } else { $HOME }
$PluginName = "gemini-gpt-duo"
$InstallDir = Join-Path $HomeDir ".gemini\config\plugins\$PluginName"
$DataDir = Join-Path $HomeDir ".gemini\codex-duo"

Write-Host "=== Gemini x GPT Duo Uninstaller (Windows) ==="

if (Test-Path -LiteralPath $InstallDir) {
    Remove-Item -LiteralPath $InstallDir -Recurse -Force
    Write-Host "Removed plugin directory: $InstallDir"
} else {
    Write-Host "Plugin directory not found (already removed): $InstallDir"
}

function Remove-DuoLauncher {
    param([string]$Target)
    if (Test-Path -LiteralPath $Target -PathType Leaf) {
        $text = Get-Content -LiteralPath $Target -Raw -ErrorAction SilentlyContinue
        if ($text -and $text.Contains("gemini-gpt-duo launcher")) {
            Remove-Item -LiteralPath $Target -Force
            Write-Host "Removed CLI launcher: $Target"
        }
    }
}

$candidateDirs = @()
if ($BinDir) { $candidateDirs += $BinDir }
$candidateDirs += (Join-Path $HomeDir ".local\bin")

foreach ($dir in ($candidateDirs | Select-Object -Unique)) {
    if (-not $dir) { continue }
    Remove-DuoLauncher -Target (Join-Path $dir "duo-watch.cmd")
    Remove-DuoLauncher -Target (Join-Path $dir "duo-analyze.cmd")
}

if ($PurgeData) {
    if (Test-Path -LiteralPath $DataDir) {
        Remove-Item -LiteralPath $DataDir -Recurse -Force
        Write-Host "Purged data directory: $DataDir"
    }
} else {
    if (Test-Path -LiteralPath $DataDir) {
        Write-Host "Preserved archive & metrics data at: $DataDir (pass -PurgeData to remove)"
    }
}

Write-Host ""
Write-Host "Uninstalled cleanly."
