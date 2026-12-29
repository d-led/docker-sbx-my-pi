# Public MIT one-liner launcher for the composed my-pi bundle:
#   * ghcr.io/zubtsov/my-pi:latest   (docker.io/sbx/pi + sbx-pi-web + sbx-host-browser)
#   * zubtsov/host-browser-mcp       (visible host Chrome BiDi MCP on :8765)
#   * zubtsov/local-speech-server    (local EN/DE/RU STT/TTS server on :7900, TinyASR auto-downloads verified DLL)
#   * zubtsov/pi-web-voice           (Voice Dock reverse-proxy gateway on :7860 with --sandbox management)
#
# Run directly from Windows PowerShell (no git clone required):
#   irm https://raw.githubusercontent.com/zubtsov/docker-sbx-my-pi/main/run.ps1 | iex
#
param(
    [string]$Sandbox = "my-pi",
    [string]$Workspace = "",
    [int]$UiPort = 7860,
    [int]$SpeechPort = 7900,
    [int]$BrowserPort = 8765,
    [int]$PiWebPort = 30141,
    [string]$SttModel = "tinyasr",
    [string]$TtsEngine = "piper",
    [switch]$NoOpen
)

$ErrorActionPreference = "Stop"

function Refresh-SessionPath {
    $machinePath = [System.Environment]::GetEnvironmentVariable("Path", "Machine")
    $userPath = [System.Environment]::GetEnvironmentVariable("Path", "User")
    $env:Path = "$env:Path;$machinePath;$userPath"
}

function Get-SandboxEntry([string]$Name) {
    $raw = (sbx ls --json 2>$null) -join ""
    if (-not $raw -or -not $raw.Trim().StartsWith("[")) { return $null }
    try {
        $items = $raw | ConvertFrom-Json
        foreach ($item in $items) {
            if ($item.name -eq $Name) { return $item }
        }
    } catch {
        return $null
    }
    return $null
}

function ConvertTo-SandboxPath([string]$HostPath) {
    if ($HostPath -match '^([A-Za-z]):[\\/](.*)$') {
        $drive = $matches[1].ToLowerInvariant()
        $rest = ($matches[2] -replace '\\', '/').TrimEnd('/')
        if ($rest) { return "/$drive/$rest" }
        return "/$drive"
    }
    return $HostPath
}

if (-not (Get-Command uv -ErrorAction SilentlyContinue)) {
    Write-Host "Installing uv (astral-sh.uv) via winget..."
    winget install --id astral-sh.uv -e --accept-package-agreements --accept-source-agreements
    Refresh-SessionPath
}
if (-not (Get-Command sbx -ErrorAction SilentlyContinue)) {
    Write-Host "Installing Docker Sandboxes CLI (Docker.sbx) via winget..."
    winget install -h Docker.sbx --accept-package-agreements --accept-source-agreements
    Refresh-SessionPath
}

# Allow ghcr.io/zubtsov/ kits in sbx settings.
$kitPrefix = "ghcr.io/zubtsov/"
$rawSources = (sbx settings get kit.allowedSources 2>$null) -join ""
$sources = if ($rawSources -and $rawSources.Trim().StartsWith("[")) { @($rawSources | ConvertFrom-Json) } else { @("docker.io/", "dhi.io/") }
if (($sources -notcontains "*") -and ($sources -notcontains $kitPrefix)) {
    $sources += $kitPrefix
    $escaped = (($sources | ConvertTo-Json -Compress)).Replace('"', '\"')
    sbx settings set kit.allowedSources $escaped | Out-Null
}

# Create sandbox from ghcr.io/zubtsov/my-pi:latest if not present.
$targetWs = if ($Workspace) { (Resolve-Path $Workspace).Path } else { (Get-Location).Path }
$sandboxEntry = Get-SandboxEntry -Name $Sandbox
if (-not $sandboxEntry) {
    Write-Host "Creating sandbox '$Sandbox' from ghcr.io/zubtsov/my-pi:latest ($targetWs)..."
    sbx create --no-progress --name $Sandbox --kit-arg "host_browser_port=$BrowserPort" ghcr.io/zubtsov/my-pi:latest $targetWs
    if ($LASTEXITCODE -ne 0) { exit $LASTEXITCODE }
    sbx policy allow network --sandbox $Sandbox --protocol tcp,udp "**" | Out-Null
    $sandboxEntry = Get-SandboxEntry -Name $Sandbox
} elseif ($sandboxEntry.workspaces -and $sandboxEntry.workspaces.Count -gt 0) {
    $mountedWs = [string]$sandboxEntry.workspaces[0]
    if (-not [string]::Equals($mountedWs.TrimEnd('\', '/'), $targetWs.TrimEnd('\', '/'), [System.StringComparison]::OrdinalIgnoreCase)) {
        Write-Host "Note: existing sandbox '$Sandbox' is mounted to '$mountedWs' (not '$targetWs')."
    }
}

$sandboxCwd = if ($sandboxEntry -and $sandboxEntry.effective_working_dir) {
    [string]$sandboxEntry.effective_working_dir
} else {
    ConvertTo-SandboxPath -HostPath $targetWs
}
$uiUrl = "http://127.0.0.1:$UiPort"
if ($sandboxCwd) {
    $uiUrl = "$uiUrl/?cwd=$([uri]::EscapeDataString($sandboxCwd))"
}

# Ensure default Piper voices exist.
Write-Host "Ensuring default EN/DE/RU Piper voices..."
uvx --python 3.14 --from "git+https://github.com/zubtsov/local-speech-server.git" local-speech-download-voices

# Launch host-browser-mcp, local-speech-server, and pi-web-voice (--sandbox manages pi-web & port publishing).
$children = @()
try {
    Write-Host "Starting host-browser-mcp on http://127.0.0.1:$BrowserPort/mcp ..."
    $children += Start-Process -FilePath "uvx" -ArgumentList @(
        "--python", "3.14", "--from", "git+https://github.com/zubtsov/host-browser-mcp.git",
        "host-browser-mcp", "--port", "$BrowserPort"
    ) -NoNewWindow -PassThru

    Write-Host "Starting local-speech-server on http://127.0.0.1:$SpeechPort (STT=$SttModel, TTS=$TtsEngine)..."
    $children += Start-Process -FilePath "uvx" -ArgumentList @(
        "--python", "3.14", "--from", "git+https://github.com/zubtsov/local-speech-server.git",
        "local-speech-server", "--port", "$SpeechPort", "--stt-model", $SttModel, "--tts-engine", $TtsEngine
    ) -NoNewWindow -PassThru

    if (-not $NoOpen) {
        Start-Process $uiUrl
    }
    Write-Host "Starting pi-web-voice gateway for sandbox '$Sandbox' on $uiUrl (Ctrl+C to stop)..."
    uvx --python 3.14 --from "git+https://github.com/zubtsov/pi-web-voice.git" pi-web-voice `
        --sandbox $Sandbox `
        --sandbox-port $PiWebPort `
        --speech-server-url "http://127.0.0.1:$SpeechPort" `
        --port $UiPort
} finally {
    foreach ($p in $children) {
        if ($p -and -not $p.HasExited) {
            Stop-Process -Id $p.Id -Force -ErrorAction SilentlyContinue
        }
    }
}
