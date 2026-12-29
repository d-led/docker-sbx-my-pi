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
    [string]$Provider = "",
    [string]$Model = "",
    [string]$MetaApiKeyEnv = "",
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

function Get-SbxSecretSummary([string]$SandboxName) {
    $result = [ordered]@{
        ServiceNames = @()
        MetaKeyEnv   = ""
    }
    $raw = (sbx secret ls --json 2>$null) -join ""
    if (-not $raw -or -not $raw.Trim().StartsWith("{")) {
        return [pscustomobject]$result
    }
    try {
        $parsed = $raw | ConvertFrom-Json
    } catch {
        return [pscustomobject]$result
    }
    if ($parsed.secrets) {
        $result.ServiceNames = @(
            $parsed.secrets |
                Where-Object { ($_.scope -eq "global" -or $_.scope -eq $SandboxName) -and $_.type -eq "service" } |
                ForEach-Object { [string]$_.name } |
                Select-Object -Unique
        )
    }
    if ($parsed.custom_secrets) {
        $metaSecrets = @(
            $parsed.custom_secrets |
                Where-Object {
                    ($_.scope -eq "global" -or $_.scope -eq $SandboxName) -and
                    $_.env -and
                    ($_.targets -contains "api.meta.ai")
                }
        )
        # Prefer sandbox-scoped over global, and Pi's native META_API_KEY over MODEL_API_KEY.
        $preferred = $metaSecrets |
            Sort-Object @{ Expression = { if ($_.scope -eq $SandboxName) { 0 } else { 1 } } },
                        @{ Expression = { if ($_.env -eq "META_API_KEY") { 0 } elseif ($_.env -eq "MODEL_API_KEY") { 1 } else { 2 } } } |
            Select-Object -First 1
        if ($preferred) {
            $result.MetaKeyEnv = [string]$preferred.env
        }
    }
    return [pscustomobject]$result
}

function Set-PiDefaultProvider(
    [string]$SandboxName,
    [string]$ProviderName,
    [string]$ModelName,
    [string]$ApiKeyEnv,
    [bool]$Force
) {
    $payload = [ordered]@{
        provider  = $ProviderName
        model     = $ModelName
        apiKeyEnv = $ApiKeyEnv
        force     = $Force
    } | ConvertTo-Json -Compress
    $payloadB64 = [Convert]::ToBase64String([System.Text.Encoding]::UTF8.GetBytes($payload))
    $nodeScript = @"
const fs = require("fs");
const os = require("os");
const path = require("path");
const cfg = JSON.parse(Buffer.from("$payloadB64", "base64").toString("utf8"));
const agentDir = path.join(os.homedir(), ".pi", "agent");
fs.mkdirSync(agentDir, { recursive: true });

function readJson(filePath) {
  try {
    const parsed = JSON.parse(fs.readFileSync(filePath, "utf8"));
    return parsed && typeof parsed === "object" ? parsed : {};
  } catch {
    return {};
  }
}

let changed = false;
if (cfg.provider === "meta" && cfg.apiKeyEnv && cfg.apiKeyEnv !== "META_API_KEY") {
  const modelsPath = path.join(agentDir, "models.json");
  const models = readJson(modelsPath);
  if (!models["`$schema"]) models["`$schema"] = "https://pi.dev/schemas/models.schema.json";
  if (!models.providers || typeof models.providers !== "object") models.providers = {};
  const meta = models.providers.meta && typeof models.providers.meta === "object" ? models.providers.meta : {};
  if (cfg.force || !meta.apiKey) {
    meta.apiKey = "`$" + cfg.apiKeyEnv;
    models.providers.meta = meta;
    fs.writeFileSync(modelsPath, JSON.stringify(models, null, 2) + "\n", "utf8");
    changed = true;
  }
}

if (cfg.provider || cfg.model) {
  const settingsPath = path.join(agentDir, "settings.json");
  const settings = readJson(settingsPath);
  if (!settings["`$schema"]) settings["`$schema"] = "https://pi.dev/schemas/settings.schema.json";
  let settingsChanged = false;
  if (cfg.provider && (cfg.force || !settings.defaultProvider)) {
    settings.defaultProvider = cfg.provider;
    settingsChanged = true;
  }
  if (cfg.model && (cfg.force || !settings.defaultModel)) {
    settings.defaultModel = cfg.model;
    settingsChanged = true;
  }
  if (settingsChanged) {
    fs.writeFileSync(settingsPath, JSON.stringify(settings, null, 2) + "\n", "utf8");
    changed = true;
  }
}

process.stdout.write(changed ? "updated\n" : "unchanged\n");
"@ -replace "`r`n", "`n"
    $scriptB64 = [Convert]::ToBase64String([System.Text.Encoding]::UTF8.GetBytes($nodeScript))
    $out = sbx exec --no-progress $SandboxName bash -lc "echo $scriptB64 | base64 -d | node"
    if ($LASTEXITCODE -ne 0) {
        Write-Warning "Could not configure Pi default provider in sandbox '$SandboxName'."
        return
    }
    if ((($out -join "").Trim()) -eq "updated") {
        $keyNote = if ($ApiKeyEnv) { " (via `$$ApiKeyEnv)" } else { "" }
        Write-Host "Configured Pi default model: $ProviderName/$ModelName$keyNote."
    }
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

# Resolve default LLM provider from explicit flags or existing sbx secrets.
$secretSummary = Get-SbxSecretSummary -SandboxName $Sandbox
$hasAnthropicSecret = $secretSummary.ServiceNames -contains "anthropic"
$hasOtherLlmSecret = @($secretSummary.ServiceNames | Where-Object { $_ -in @("openai", "google", "openrouter", "groq", "mistral", "nebius", "xai") }).Count -gt 0
$explicitProviderConfig = [bool]($Provider -or $Model -or $MetaApiKeyEnv)
$resolvedMetaKeyEnv = if ($MetaApiKeyEnv) { $MetaApiKeyEnv } else { $secretSummary.MetaKeyEnv }
$resolvedProvider = $Provider
$resolvedModel = $Model
if (-not $resolvedProvider) {
    if ($MetaApiKeyEnv -or ($resolvedMetaKeyEnv -and -not $hasAnthropicSecret)) {
        $resolvedProvider = "meta"
    }
}
if ($resolvedProvider -eq "meta" -and -not $resolvedModel) {
    $resolvedModel = "muse-ember-1.1"
}

# Create sandbox from ghcr.io/zubtsov/my-pi:latest if not present.
$targetWs = if ($Workspace) { (Resolve-Path $Workspace).Path } else { (Get-Location).Path }
$sandboxEntry = Get-SandboxEntry -Name $Sandbox
if (-not $sandboxEntry) {
    Write-Host "Creating sandbox '$Sandbox' from ghcr.io/zubtsov/my-pi:latest ($targetWs)..."
    $createArgs = @("create", "--no-progress")
    # Avoid interactive Anthropic credential prompt when using another provider or no anthropic secret is stored.
    if (-not $hasAnthropicSecret -or ($resolvedProvider -and $resolvedProvider -ne "anthropic")) {
        $createArgs += "--no-input"
    }
    $createArgs += @("--name", $Sandbox, "--kit-arg", "host_browser_port=$BrowserPort", "ghcr.io/zubtsov/my-pi:latest", $targetWs)
    & sbx @createArgs
    if ($LASTEXITCODE -ne 0) { exit $LASTEXITCODE }
    sbx policy allow network --sandbox $Sandbox --protocol tcp,udp "**" | Out-Null
    if ($LASTEXITCODE -ne 0) {
        Write-Warning "Could not add wildcard outbound network policy for sandbox '$Sandbox' (exit code $LASTEXITCODE)."
    }
    $sandboxEntry = Get-SandboxEntry -Name $Sandbox
} elseif ($sandboxEntry.workspaces -and $sandboxEntry.workspaces.Count -gt 0) {
    $mountedWs = [string]$sandboxEntry.workspaces[0]
    if (-not [string]::Equals($mountedWs.TrimEnd('\', '/'), $targetWs.TrimEnd('\', '/'), [System.StringComparison]::OrdinalIgnoreCase)) {
        Write-Host "Note: existing sandbox '$Sandbox' is mounted to '$mountedWs' (not '$targetWs')."
    }
}

# sbx normalizes host.docker.internal:<port> to localhost:<port> during policy checks,
# so ensure localhost:$BrowserPort is allowed even for pre-existing sandboxes.
$browserTarget = "localhost:$BrowserPort"
sbx policy check network --sandbox $Sandbox $browserTarget *> $null
if ($LASTEXITCODE -ne 0) {
    sbx policy allow network --sandbox $Sandbox $browserTarget | Out-Null
    if ($LASTEXITCODE -ne 0) {
        Write-Warning "Could not allow '$browserTarget' for sandbox '$Sandbox' (exit code $LASTEXITCODE)."
    } else {
        Write-Host "Allowed '$browserTarget' in sbx policy for sandbox '$Sandbox'."
    }
}

if ($resolvedProvider -eq "meta") {
    if ($resolvedMetaKeyEnv) {
        Set-PiDefaultProvider -SandboxName $Sandbox -ProviderName "meta" -ModelName $resolvedModel -ApiKeyEnv $resolvedMetaKeyEnv -Force $explicitProviderConfig
    } else {
        Write-Host "Note: No api.meta.ai secret found in sbx. Add your token with:"
        Write-Host "  'YOUR_TOKEN' | sbx secret set-custom --host api.meta.ai --env META_API_KEY --header Authorization --value-stdin"
    }
} elseif (-not $hasAnthropicSecret -and -not $hasOtherLlmSecret -and -not $resolvedProvider) {
    Write-Host "Note: No LLM provider secret found in sbx. To use Meta Muse Ember 1.1, run:"
    Write-Host "  'YOUR_TOKEN' | sbx secret set-custom --host api.meta.ai --env META_API_KEY --header Authorization --value-stdin"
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

# Ensure default Piper voices exist and install optional TTS extras (NeuTTS Mini 1, Kartoffel Nano)
# so switching engines in Host & Voice settings works without missing-module warnings.
$speechServerSpec = "local-speech-server[all-tts] @ git+https://github.com/zubtsov/local-speech-server.git"
Write-Host "Ensuring default EN/DE/RU Piper voices..."
uvx --python 3.14 --from $speechServerSpec local-speech-download-voices

# Launch host-browser-mcp, local-speech-server, and pi-web-voice (--sandbox manages pi-web & port publishing).
$browserDataDir = (Join-Path $targetWs ".host-browser").TrimEnd('\', '/')
$children = @()
try {
    Write-Host "Starting host-browser-mcp on http://127.0.0.1:$BrowserPort/mcp (state: $browserDataDir) ..."
    $children += Start-Process -FilePath "uvx" -ArgumentList @(
        "--python", "3.14", "--from", "git+https://github.com/zubtsov/host-browser-mcp.git",
        "host-browser-mcp", "--port", "$BrowserPort", "--user-data-dir", "`"$browserDataDir`""
    ) -NoNewWindow -PassThru

    Write-Host "Starting local-speech-server on http://127.0.0.1:$SpeechPort (STT=$SttModel, TTS=$TtsEngine)..."
    $children += Start-Process -FilePath "uvx" -ArgumentList @(
        "--python", "3.14", "--from", "`"$speechServerSpec`"",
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
