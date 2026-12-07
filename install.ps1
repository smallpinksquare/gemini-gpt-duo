[CmdletBinding()]
param(
    [switch]$Dev,
    [switch]$SkipTests,
    [switch]$NoPathUpdate,
    [string]$Model = $(if ($env:DUO_MODEL) { $env:DUO_MODEL } else { "gpt-6.2-astra" }),
    [string]$Effort = $(if ($env:DUO_EFFORT) { $env:DUO_EFFORT } else { "xhigh" }),
    [string]$CodexBin = $env:CODEX_BIN,
    [string]$NodeBin = $env:NODE_BIN,
    [string]$BinDir = $env:DUO_BIN_DIR
)

$ErrorActionPreference = "Stop"

$ScriptDir = Split-Path -Parent $MyInvocation.MyCommand.Path
$HomeDir = if ($env:DUO_HOME) { $env:DUO_HOME } elseif ($env:USERPROFILE) { $env:USERPROFILE } else { $HOME }
$PluginName = "gemini-gpt-duo"
$InstallDir = Join-Path $HomeDir ".gemini\config\plugins\$PluginName"
$DataDir = Join-Path $HomeDir ".gemini\codex-duo"
$ArchiveDir = Join-Path $DataDir "runs"
$ActiveFile = Join-Path $DataDir "active.json"
$MetricsFile = Join-Path $DataDir "metrics.jsonl"
$FeedbackFile = Join-Path $DataDir "feedback.jsonl"

function Write-Utf8NoBom {
    param([string]$Path, [string]$Content)
    $encoding = New-Object System.Text.UTF8Encoding($false)
    [System.IO.File]::WriteAllText($Path, $Content, $encoding)
}

function Resolve-NodeBinary {
    param([string]$Explicit)
    $candidates = @()
    if ($Explicit) { $candidates += $Explicit }
    $cmd = Get-Command node.exe -ErrorAction SilentlyContinue
    if (-not $cmd) { $cmd = Get-Command node -ErrorAction SilentlyContinue }
    if ($cmd) { $candidates += $cmd.Source }
    $candidates += @(
        "C:\Program Files\nodejs\node.exe",
        (Join-Path $HomeDir ".volta\bin\node.exe"),
        (Join-Path $HomeDir "scoop\apps\nodejs\current\node.exe")
    )
    foreach ($c in $candidates) {
        if ($c -and (Test-Path -LiteralPath $c -PathType Leaf)) {
            return (Resolve-Path -LiteralPath $c).Path
        }
    }
    throw "Could not find node.exe (Node.js >= 20 required). Install Node.js or pass -NodeBin."
}

function Resolve-CodexBinary {
    param([string]$Explicit)
    $candidates = @()
    if ($Explicit) { $candidates += $Explicit }
    foreach ($name in @("codex.exe", "codex.cmd", "codex.bat", "codex")) {
        $cmd = Get-Command $name -ErrorAction SilentlyContinue
        if ($cmd -and $cmd.Source -and (Test-Path -LiteralPath $cmd.Source -PathType Leaf)) {
            $candidates += $cmd.Source
        }
    }
    $appData = if ($env:APPDATA) { $env:APPDATA } else { Join-Path $HomeDir "AppData\Roaming" }
    $localAppData = if ($env:LOCALAPPDATA) { $env:LOCALAPPDATA } else { Join-Path $HomeDir "AppData\Local" }
    $candidates += @(
        (Join-Path $appData "npm\codex.exe"),
        (Join-Path $appData "npm\codex.cmd"),
        (Join-Path $localAppData "pnpm\codex.exe"),
        (Join-Path $localAppData "pnpm\codex.cmd"),
        (Join-Path $HomeDir ".volta\bin\codex.exe"),
        (Join-Path $HomeDir ".volta\bin\codex.cmd"),
        (Join-Path $HomeDir ".bun\bin\codex.exe"),
        (Join-Path $HomeDir "scoop\shims\codex.exe"),
        (Join-Path $HomeDir "scoop\shims\codex.cmd"),
        (Join-Path $HomeDir ".cargo\bin\codex.exe"),
        (Join-Path $HomeDir ".local\bin\codex.exe"),
        (Join-Path $HomeDir ".local\bin\codex.cmd")
    )
    foreach ($c in $candidates) {
        if ($c -and (Test-Path -LiteralPath $c -PathType Leaf)) {
            return (Resolve-Path -LiteralPath $c).Path
        }
    }
    throw "Could not find Codex CLI (codex.exe or codex.cmd). Install OpenAI Codex CLI ('npm i -g @openai/codex') or pass -CodexBin."
}

$ResolvedNode = Resolve-NodeBinary -Explicit $NodeBin
$ResolvedCodex = Resolve-CodexBinary -Explicit $(if ($CodexBin -and $CodexBin -ne "auto") { $CodexBin } else { "" })
$ConfigCodexBin = if ($CodexBin) { $CodexBin } else { "auto" }
$ResolvedBinDir = if ($BinDir) { $BinDir } else { Join-Path $HomeDir ".local\bin" }

$NodeVersion = (& $ResolvedNode --version).Trim()
$NodeMajor = [int](& $ResolvedNode -p 'Number(process.versions.node.split(".")[0])')
if ($NodeMajor -lt 20) {
    throw "Node.js >= 20 is required (found $NodeVersion)."
}

Write-Host "=== Gemini x GPT Duo Installer (Windows) ==="
Write-Host "Source repo   : $ScriptDir"
Write-Host "Install mode  : $(if ($Dev) { 'dev (linked to repo)' } else { 'self-contained copy' })"
Write-Host "Node binary   : $ResolvedNode ($NodeVersion)"
Write-Host "Codex binary  : $ResolvedCodex"
Write-Host "CODEX_BIN cfg : $ConfigCodexBin"
Write-Host "Default model : $Model (effort=$Effort, fast=off)"
Write-Host "Plugin dir    : $InstallDir"
Write-Host "CLI bin dir   : $ResolvedBinDir"
Write-Host "Archive dir   : $ArchiveDir"

if (-not $SkipTests) {
    Write-Host ""
    Write-Host "[1/5] Running MCP server unit tests..."
    & $ResolvedNode --test (Join-Path $ScriptDir "mcp-server\test\runner.test.mjs")
    if ($LASTEXITCODE -ne 0) { throw "Unit tests failed with exit code $LASTEXITCODE" }
} else {
    Write-Host ""
    Write-Host "[1/5] Skipping unit tests (-SkipTests)."
}

Write-Host ""
Write-Host "[2/5] Preparing global plugin & archive directories..."
foreach ($dir in @(
    (Join-Path $InstallDir "rules"),
    (Join-Path $InstallDir "scripts"),
    (Join-Path $InstallDir "assets"),
    $ArchiveDir,
    $ResolvedBinDir
)) {
    New-Item -ItemType Directory -Force -Path $dir | Out-Null
}

if ($Dev) {
    $ServerEntry = Join-Path $ScriptDir "mcp-server\src\server.mjs"
    $WatchEntry = Join-Path $ScriptDir "mcp-server\src\watch-cli.mjs"
    $AnalyzeEntry = Join-Path $ScriptDir "mcp-server\src\analyze-cli.mjs"
} else {
    $ServerDir = Join-Path $InstallDir "server"
    New-Item -ItemType Directory -Force -Path $ServerDir | Out-Null
    Copy-Item -Path (Join-Path $ScriptDir "mcp-server\src\*.mjs") -Destination $ServerDir -Force
    $ServerEntry = Join-Path $ServerDir "server.mjs"
    $WatchEntry = Join-Path $ServerDir "watch-cli.mjs"
    $AnalyzeEntry = Join-Path $ServerDir "analyze-cli.mjs"
}

Write-Host "[3/5] Installing plugin manifest, logo, rules, hook script, and rendered configs..."
Copy-Item -Path (Join-Path $ScriptDir "plugin\plugin.json") -Destination (Join-Path $InstallDir "plugin.json") -Force
Copy-Item -Path (Join-Path $ScriptDir "plugin\assets\logo.svg") -Destination (Join-Path $InstallDir "assets\logo.svg") -Force
Copy-Item -Path (Join-Path $ScriptDir "plugin\rules\AGENTS.md") -Destination (Join-Path $InstallDir "rules\AGENTS.md") -Force
Copy-Item -Path (Join-Path $ScriptDir "plugin\scripts\session-check.mjs") -Destination (Join-Path $InstallDir "scripts\session-check.mjs") -Force

# Render JSON configs safely via Node JSON.stringify so Windows backslashes & spaces are always valid JSON
$McpConfigPath = Join-Path $InstallDir "mcp_config.json"
$HooksConfigPath = Join-Path $InstallDir "hooks.json"

& $ResolvedNode -e '
const fs = require("fs");
const [mcpPath, hooksPath, nodeBin, codexBin, serverEntry, model, effort, archiveDir, activeFile, metricsFile, feedbackFile] = process.argv.slice(1);
const mcpCfg = {
  mcpServers: {
    codex: {
      command: nodeBin,
      args: [serverEntry],
      env: {
        CODEX_BIN: codexBin,
        DUO_DEFAULT_MODEL: model,
        DUO_DEFAULT_EFFORT: effort,
        DUO_DISABLE_FAST: "true",
        DUO_IGNORE_USER_CONFIG: "true",
        DUO_REASONING_SUMMARY: "concise",
        DUO_ARCHIVE_DIR: archiveDir,
        DUO_ACTIVE_FILE: activeFile,
        DUO_METRICS_FILE: metricsFile,
        DUO_FEEDBACK_FILE: feedbackFile,
        DUO_SYNC_WAIT_SEC: "120",
        DUO_MAX_RUNTIME_SEC: "14400",
        DUO_STALL_WARN_SEC_CMD: "1800",
        DUO_ISOLATION_MODE: "digest_only",
        DUO_INLINE_THRESHOLD_CHARS: "800"
      }
    }
  }
};
fs.writeFileSync(mcpPath, JSON.stringify(mcpCfg, null, 2) + "\n", "utf8");

const hooksCfg = {
  "duo-codex-preflight": {
    SessionStart: [
      {
        type: "command",
        command: `"${nodeBin}" ./scripts/session-check.mjs`,
        timeout: 5
      }
    ]
  }
};
fs.writeFileSync(hooksPath, JSON.stringify(hooksCfg, null, 2) + "\n", "utf8");
' $McpConfigPath $HooksConfigPath $ResolvedNode $ConfigCodexBin $ServerEntry $Model $Effort $ArchiveDir $ActiveFile $MetricsFile $FeedbackFile
if ($LASTEXITCODE -ne 0) { throw "Failed to render JSON configuration files." }

Write-Host "[4/5] Installing global Windows CLI commands (duo-watch.cmd, duo-analyze.cmd)..."
$WatchLauncher = Join-Path $ResolvedBinDir "duo-watch.cmd"
$AnalyzeLauncher = Join-Path $ResolvedBinDir "duo-analyze.cmd"

Write-Utf8NoBom -Path $WatchLauncher -Content "@echo off`r`n@rem gemini-gpt-duo launcher`r`n`"$ResolvedNode`" `"$WatchEntry`" %*`r`n"
Write-Utf8NoBom -Path $AnalyzeLauncher -Content "@echo off`r`n@rem gemini-gpt-duo launcher`r`n`"$ResolvedNode`" `"$AnalyzeEntry`" %*`r`n"
Write-Host "  Installed CLI: $WatchLauncher"
Write-Host "  Installed CLI: $AnalyzeLauncher"

if (-not $NoPathUpdate) {
    $currentUserPath = [Environment]::GetEnvironmentVariable("Path", "User")
    $segments = @()
    if ($currentUserPath) { $segments = $currentUserPath -split ";" | Where-Object { $_ } }
    if (-not ($segments | Where-Object { $_.TrimEnd("\") -ieq $ResolvedBinDir.TrimEnd("\") })) {
        $newPath = if ($currentUserPath) { "$currentUserPath;$ResolvedBinDir" } else { $ResolvedBinDir }
        [Environment]::SetEnvironmentVariable("Path", $newPath, "User")
        Write-Host "  Added $ResolvedBinDir to User PATH (restart terminal to pick up)."
    }
}

Write-Host "[5/5] Validating generated JSON configs, SessionStart hook, and CLI tools..."
& $ResolvedNode -e '
const fs = require("fs");
for (const p of process.argv.slice(1)) {
  JSON.parse(fs.readFileSync(p, "utf8"));
  console.log("  OK:", p);
}
' (Join-Path $InstallDir "plugin.json") $McpConfigPath $HooksConfigPath
if ($LASTEXITCODE -ne 0) { throw "JSON validation failed." }

Push-Location $InstallDir
try {
    $hookOut = "{}" | & $ResolvedNode "./scripts/session-check.mjs"
    Write-Host "  SessionStart hook output: $hookOut"
} finally {
    Pop-Location
}

& $WatchLauncher --help | Out-Null
if ($LASTEXITCODE -ne 0) { throw "duo-watch.cmd --help failed." }
Write-Host "  duo-watch.cmd --help: OK"

& $AnalyzeLauncher --help | Out-Null
if ($LASTEXITCODE -ne 0) { throw "duo-analyze.cmd --help failed." }
Write-Host "  duo-analyze.cmd --help: OK"

Write-Host ""
Write-Host "Installed successfully!"
Write-Host "Antigravity discovers $InstallDir automatically across all workspaces."
Write-Host "Open a new Antigravity conversation (or toggle gemini-gpt-duo in Customizations) to activate."
