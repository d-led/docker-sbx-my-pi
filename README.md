# docker-sbx-my-pi

Personal Docker Sandbox Kit (v3 `kind: set`) for the **Pi coding agent**, published as `ghcr.io/zubtsov/my-pi`.

## Included components

| Ref / Capability | Role | Source |
|---|---|---|
| `docker.io/sbx/pi:latest` | Official Pi workload (Debian 13 / trixie, Node 24, `pi`, `git`, `curl`, `jq`, `rg`, `fd`, `docker` CLI, clipboard bridge) | Docker Hub `sbx/pi` |
| `ghcr.io/zubtsov/sbx-pi-web:latest` | Pre-installs `@agegr/pi-web` (`/usr/local/bin/pi-web`) so Pi Web launches immediately on boot | [`zubtsov/docker-sbx-pi-web`](https://github.com/zubtsov/docker-sbx-pi-web) |
| Built-in `host-browser` capabilities (`set.yaml`) | Registers `host-browser` MCP (`http://host.docker.internal:<port>/mcp`), network policy, and CAPTCHA/cookie browsing rules directly in this kit | [`set.yaml`](set.yaml) + [`host_browser_proxy.py`](host_browser_proxy.py) |

### Host services

To get full voice + visible vanilla Chrome parity on the host alongside this sandbox kit:

- **Host Browser CDP Proxy (built into this repo):** [`host_browser_proxy.py`](host_browser_proxy.py) on `127.0.0.1:8765/mcp` — launches visible vanilla Windows Chrome with a persistent `--user-data-dir` and `--remote-debugging-port` (no Selenium, no WebDriver BiDi, no `--enable-automation`), attaches official [`chrome-devtools-mcp`](https://github.com/ChromeDevTools/chrome-devtools-mcp), and enforces configurable per-origin random click/navigation delays (default `1.0`–`2.0`s).
- **Local EN/DE/RU Speech Server:** [`zubtsov/local-speech-server`](https://github.com/zubtsov/local-speech-server) (`local-speech-server` on `127.0.0.1:7900`, using `tinyasr.dll` published by [`zubtsov/tinyasr`](https://github.com/zubtsov/tinyasr))
- **Pi Web Voice Gateway & Extension:** [`zubtsov/pi-web-voice`](https://github.com/zubtsov/pi-web-voice) (`pi-web-voice` on `127.0.0.1:7860`)

## Related repositories

Modular repositories involved in this stack:

| Component | Repository | License | Artifact / Purpose |
|---|---|---|---|
| **Pi Sandbox Kit (`set`) & Browser Proxy** | [`zubtsov/docker-sbx-my-pi`](https://github.com/zubtsov/docker-sbx-my-pi) | MIT | `ghcr.io/zubtsov/my-pi:latest`, one-liner [`run.ps1`](run.ps1), and [`host_browser_proxy.py`](host_browser_proxy.py) (vanilla host Chrome CDP + `chrome-devtools-mcp` on `:8765`) |
| **Pi Web Mixin** | [`zubtsov/docker-sbx-pi-web`](https://github.com/zubtsov/docker-sbx-pi-web) | MIT | `ghcr.io/zubtsov/sbx-pi-web:latest` (pre-baked `@agegr/pi-web`) |
| **Local Speech Server** | [`zubtsov/local-speech-server`](https://github.com/zubtsov/local-speech-server) | MIT | EN/DE/RU STT (`tinyasr`, `faster-whisper`) & TTS (`piper`, `kartoffel-nano`) (`:7900`) |
| **Pi Web Voice Gateway** | [`zubtsov/pi-web-voice`](https://github.com/zubtsov/pi-web-voice) | MIT | Voice Dock reverse-proxy gateway (`:7860`), `--sandbox` bridge & Docker `sbx login` UI |
| **TinyASR Windows Binaries** | [`zubtsov/tinyasr`](https://github.com/zubtsov/tinyasr) | Apache-2.0 | Fork of [`dkaraush/tinyasr`](https://github.com/dkaraush/tinyasr) publishing MSVC x64 `tinyasr.dll` GitHub Releases |

## Architecture (C4)

The diagrams below follow the C4 model at levels 1–3:

- **Level 1 — System Context:** the `my-pi Stack` software system, its user and the external systems it interacts with.
- **Level 2 — Containers:** the system boundary with its main deployable units (the sandbox container and host services) and how they communicate.
- **Level 3 — Components:** the internals of the `Pi Sandbox Container`, with each component's responsibilities and relationships.

Blue elements are in scope; grey elements are external systems, containers or data stores. To keep the arrows readable, some secondary details (registries, Chrome, the LLM API endpoint and the cleanup watchdog) are folded into node descriptions.

### Level 1 — System Context

```mermaid
C4Context
    title Level 1 — System Context: my-pi Personal Docker Sandbox Kit

    Person(developer, "Developer", "Builds and runs Pi on Windows")

    System_Ext(github, "GitHub", "Public MIT repos, run.ps1, host_browser_proxy.py, uvx sources and TinyASR binaries")
    System_Ext(sbx, "Docker Sandboxes (sbx)", "Kit pulls, sandbox lifecycle, secrets, policy and ports")

    System_Ext(chrome, "Windows Chrome", "Visible vanilla host Chrome driven via CDP")

    System(myPi, "my-pi Stack", "Composed kit set, launcher and host services")

    System_Ext(registries, "OCI Registries", "Docker Hub and GHCR kit images")

    SystemDb_Ext(workspace, "Project Workspace", "Host directory mounted into sandbox")

    System_Ext(llm, "LLM Provider APIs", "Anthropic API or Meta api.meta.ai")

    Rel(developer, myPi, "Runs launcher; uses Pi Web", "PowerShell / :7860")
    Rel(myPi, sbx, "Creates / configures sandbox")
    Rel(sbx, registries, "Pulls images", "HTTPS")
    Rel(myPi, github, "Fetches launcher and services", "HTTPS")
    Rel(myPi, chrome, "Browser CDP", "CDP / MCP :8765")
    Rel(myPi, workspace, "Mounts workspace", "Bind mount")
    Rel(myPi, llm, "Model requests", "HTTPS")

    UpdateRelStyle(myPi, github, $offsetY="-60")
    UpdateRelStyle(sbx, registries, $offsetY="-60")
    UpdateRelStyle(myPi, sbx, $offsetY="30")
    UpdateRelStyle(myPi, chrome, $offsetX="-38", $offsetY="-15")
    UpdateRelStyle(developer, myPi, $offsetX="-15", $offsetY="-8")

    UpdateLayoutConfig($c4ShapeInRow="3", $c4BoundaryInRow="1")
```

### Level 2 — Containers

```mermaid
C4Container
    title Level 2 — Containers: my-pi Stack

    System_Boundary(stack, "my-pi Stack") {
        Container(browserProxy, "host_browser_proxy.py", "Python (uv) + chrome-devtools-mcp", "Streamable HTTP MCP proxy on :8765 with per-origin click delays; launches vanilla Windows Chrome with custom --user-data-dir over CDP")
        Container(sandbox, "Pi Sandbox Container", "Docker Sandbox / OCI kit set", "Debian 13, Node 24, Pi agent, Pi Web and host-browser MCP configuration")
        Container(gateway, "pi-web-voice Voice Gateway", "Python via uvx", "Voice Dock reverse proxy and sandbox bridge on host port 7860; browser opens Pi Web UI through it")
        Container(launcher, "run.ps1 Launcher", "PowerShell", "Bootstraps uv, Node.js and sbx, resolves provider, creates sandbox and supervises host services and cleanup watchdog")
        Container(speech, "local-speech-server", "Python via uvx", "Local EN/DE/RU STT and TTS on port 7900")
    }

    ContainerDb_Ext(workspace, "Project Workspace", "Host bind mount", "Project files edited by Pi")
    System_Ext(llm, "LLM Provider API", "External HTTPS API", "Anthropic API or Meta api.meta.ai")
    System_Ext(sbx, "Docker Sandboxes (sbx)", "CLI and runtime", "Pulls kit images, creates / runs sandbox, secrets, policy and port publishing")
    Person(developer, "Developer", "Windows user of Pi")

    Rel(developer, launcher, "Runs one-liner", "PowerShell")
    Rel(launcher, gateway, "Starts services")
    Rel(launcher, sbx, "Creates / runs")
    Rel(sbx, sandbox, "Runs sandbox")
    Rel(gateway, sandbox, "Proxies UI", "port 30141")
    Rel(gateway, speech, "STT / TTS", "HTTP :7900")
    Rel(sandbox, browserProxy, "MCP calls", "HTTP :8765")
    Rel(sandbox, workspace, "Reads/writes files", "Bind mount")
    Rel(sandbox, llm, "LLM calls", "HTTPS")

    UpdateRelStyle(developer, launcher, $offsetX="8", $offsetY="-35")
    UpdateRelStyle(sandbox, browserProxy, $offsetX="-38", $offsetY="-8")
    UpdateRelStyle(gateway, sandbox, $offsetX="-36", $offsetY="-8")
    UpdateRelStyle(launcher, gateway, $offsetX="-43", $offsetY="-8")
    UpdateRelStyle(launcher, sbx, $offsetX="8", $offsetY="-15")
    UpdateRelStyle(sbx, sandbox, $offsetX="8", $offsetY="-10")
    UpdateRelStyle(sandbox, workspace, $offsetX="-25", $offsetY="-15")
    UpdateRelStyle(sandbox, llm, $offsetX="-20", $offsetY="-15")
    UpdateRelStyle(gateway, speech, $offsetX="-45", $offsetY="-15")

    UpdateLayoutConfig($c4ShapeInRow="4", $c4BoundaryInRow="1")
```

### Level 3 — Components (Pi Sandbox Container)

```mermaid
C4Component
    title Level 3 — Components: Pi Sandbox Container (ghcr.io/zubtsov/my-pi:latest)

    Container_Ext(gateway, "pi-web-voice Voice Gateway", "Host process :7860", "Reverse proxy and Voice Dock")
    Container_Ext(hostBrowserProxy, "host_browser_proxy.py + chrome-devtools-mcp", "Host MCP proxy :8765", "Drives visible vanilla Windows Chrome over CDP with click pacing")

    Container_Boundary(piSandbox, "Pi Sandbox Container") {
        Component(piWeb, "Pi Web", "@agegr/pi-web by sbx-pi-web mixin", "Serves browser UI/API on sandbox port 30141 and starts sessions")
        Component(piAgent, "Pi Coding Agent", "Node.js / Pi CLI", "Runs model calls (Anthropic/Meta), shell tools and workspace edits; reads provider config")
        Component(hostBrowserIntegration, "host-browser MCP Integration", "set.yaml capabilities + MCP client", "Registers MCP endpoint, policy and CAPTCHA/cookie rules; exposes Chrome DevTools MCP tools")
        Component(clipboardBridge, "Clipboard Bridge", "sbx/pi workload utility", "Bridges clipboard between host and sandbox")
    }

    Rel(gateway, piWeb, "Reverse proxies UI and API", "published port 30141")
    Rel(piWeb, piAgent, "Starts sessions")
    Rel(piAgent, hostBrowserIntegration, "Uses MCP tools")
    Rel(hostBrowserIntegration, hostBrowserProxy, "MCP requests", "host.docker.internal:8765/mcp")
    Rel(piAgent, clipboardBridge, "Shares clipboard")

    UpdateRelStyle(gateway, piWeb, $offsetY="-40")
    UpdateRelStyle(hostBrowserIntegration, hostBrowserProxy, $offsetX="-60", $offsetY="-40")
    UpdateRelStyle(piWeb, piAgent, $offsetX="-42", $offsetY="-16")
    UpdateRelStyle(piAgent, hostBrowserIntegration, $offsetX="-43", $offsetY="-16")

    UpdateLayoutConfig($c4ShapeInRow="3", $c4BoundaryInRow="1")
```

## Quick start (One-liner)

Run the full public MIT stack (`ghcr.io/zubtsov/my-pi:latest` + `host_browser_proxy.py` + `local-speech-server` + `pi-web-voice`) on Windows PowerShell with no git clone required:

```powershell
irm https://raw.githubusercontent.com/zubtsov/docker-sbx-my-pi/main/run.ps1 | iex
```

Pressing `Ctrl+C` or closing the PowerShell window automatically stops the sandbox (`sbx stop`), unpublishes its `pi-web` port mappings, and stops all host-side services (`host_browser_proxy.py`, its `chrome-devtools-mcp` bridge and Chrome profile window, `local-speech-server`, and `pi-web-voice`) until the next run. Sandbox state is preserved and restarts automatically on the next launch.

### Host Browser Proxy configuration

[`host_browser_proxy.py`](host_browser_proxy.py) runs standalone with `uv run --script host_browser_proxy.py` and supports:

| Flag | Env var | Default |
|---|---|---|
| `--host` | — | `127.0.0.1` (loopback only) |
| `--port` | `HOST_BROWSER_PORT` | `8765` |
| `--cdp-port` | `HOST_BROWSER_CDP_PORT` | `0` (auto-pick free loopback port) |
| `--user-data-dir` | `HOST_BROWSER_USER_DATA_DIR` | `~/.host-browser-mcp/browser` (`run.ps1` uses `<workspace>\.host-browser`) |
| `--chrome-path` | — | Auto-detected system Chrome |
| `--click-delay-min` | `HOST_BROWSER_CLICK_DELAY_MIN` | `1.0` |
| `--click-delay-max` | `HOST_BROWSER_CLICK_DELAY_MAX` | `2.0` |
| `--stdio` | — | off (Streamable HTTP `/mcp`) |

`--click-delay-min` / `--click-delay-max` control the random pause (in seconds) between consecutive clicks and navigations (`click`, `navigate_page`, `new_page`) on the same website origin (`scheme://host[:port]`, shared across tabs; falling back to `pageId`). Set both to `0` to disable.

### Using Meta Model API (`muse-ember-1.1`) instead of Anthropic

Store your Meta API token once in `sbx` (avoid pasting raw keys into shell history):

```powershell
"YOUR_META_TOKEN" | sbx secret set-custom --host api.meta.ai --env META_API_KEY --header Authorization --value-stdin
```

`run.ps1` detects `META_API_KEY` (or `MODEL_API_KEY`) targeting `api.meta.ai`, skips the interactive `sbx create` Anthropic prompt (`--no-input`), and configures Pi's `~/.pi/agent/settings.json` (plus `~/.pi/agent/models.json` when using `MODEL_API_KEY`) to default to `meta/muse-ember-1.1`. You can also pass `-Provider meta -Model muse-ember-1.1` (and `-MetaApiKeyEnv MODEL_API_KEY`) when running `run.ps1` directly.

## Usage

Allow kits from `ghcr.io/zubtsov/` once in `sbx`:

```bash
sbx settings set kit.allowedSources '["docker.io/","dhi.io/","ghcr.io/zubtsov/"]'
```

Run or create a sandbox from the published kit set:

```bash
sbx run ghcr.io/zubtsov/my-pi:latest .
sbx create --name my-pi ghcr.io/zubtsov/my-pi:latest /path/to/workspace
```

Override the host browser MCP port when running multiple isolated instances:

```bash
sbx create --name my-pi-2 --kit-arg host_browser_port=8766 ghcr.io/zubtsov/my-pi:latest /path/to/workspace
```

Or validate/build locally from a checkout:

```bash
sbx kit validate .
docker buildx build . -f ./set.yaml -t ghcr.io/zubtsov/my-pi:latest --push
```

## Adding more mixins

Append additional v3 `kind: mixin` OCI references under `kits:` in [`set.yaml`](set.yaml) and bump `version`. Pushes to `main` and `v*` tags automatically publish updated artifacts to `ghcr.io/zubtsov/my-pi` via [`.github/workflows/publish.yml`](.github/workflows/publish.yml).

## License

MIT — see [LICENSE](LICENSE).
