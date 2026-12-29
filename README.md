# docker-sbx-my-pi

Personal Docker Sandbox Kit (v3 `kind: set`) for the **Pi coding agent**, published as `ghcr.io/zubtsov/my-pi`.

## Included components

| Ref | Role | Source repo |
|---|---|---|
| `docker.io/sbx/pi:latest` | Official Pi workload (Debian 13 / trixie, Node 24, `pi`, `git`, `curl`, `jq`, `rg`, `fd`, `docker` CLI, clipboard bridge) | Docker Hub `sbx/pi` |
| `ghcr.io/zubtsov/sbx-pi-web:latest` | Pre-installs `@agegr/pi-web` (`/usr/local/bin/pi-web`) so Pi Web launches immediately on boot | [`zubtsov/docker-sbx-pi-web`](https://github.com/zubtsov/docker-sbx-pi-web) |
| `ghcr.io/zubtsov/sbx-host-browser:latest` | Registers `host-browser` MCP (`http://host.docker.internal:<port>/mcp`), network policy, and CAPTCHA/cookie browsing rules | [`zubtsov/host-browser-mcp`](https://github.com/zubtsov/host-browser-mcp) |

### Companion host services

To get full voice + visible Chrome parity on the host alongside this sandbox kit:

- **Host Browser MCP:** [`zubtsov/host-browser-mcp`](https://github.com/zubtsov/host-browser-mcp) (`host-browser-mcp` on `127.0.0.1:8765`)
- **Local EN/DE/RU Speech Server:** [`zubtsov/local-speech-server`](https://github.com/zubtsov/local-speech-server) (`local-speech-server` on `127.0.0.1:7900`, using `tinyasr.dll` published by [`zubtsov/tinyasr`](https://github.com/zubtsov/tinyasr))
- **Pi Web Voice Gateway & Extension:** [`zubtsov/pi-web-voice`](https://github.com/zubtsov/pi-web-voice) (`pi-web-voice` on `127.0.0.1:7860`)

## Related repositories

Modular repositories involved in this stack (from [`zubtsov/wilhelm-kuenstlich#modular-repositories`](https://github.com/zubtsov/wilhelm-kuenstlich#modular-repositories)):

| Component | Repository | License | Artifact / Purpose |
|---|---|---|---|
| **Pi Sandbox Kit (`set`)** | [`zubtsov/docker-sbx-my-pi`](https://github.com/zubtsov/docker-sbx-my-pi) | MIT | `ghcr.io/zubtsov/my-pi:latest` + one-liner `run.ps1` |
| **Pi Web Mixin** | [`zubtsov/docker-sbx-pi-web`](https://github.com/zubtsov/docker-sbx-pi-web) | MIT | `ghcr.io/zubtsov/sbx-pi-web:latest` (pre-baked `@agegr/pi-web`) |
| **Host Browser MCP + Mixin** | [`zubtsov/host-browser-mcp`](https://github.com/zubtsov/host-browser-mcp) | MIT | Visible Windows Chrome BiDi MCP (`:8765`) + `ghcr.io/zubtsov/sbx-host-browser:latest` |
| **Local Speech Server** | [`zubtsov/local-speech-server`](https://github.com/zubtsov/local-speech-server) | MIT | EN/DE/RU STT (`tinyasr`, `faster-whisper`) & TTS (`piper`, `neutts-mini`, `kartoffel-nano`) (`:7900`) |
| **Pi Web Voice Gateway** | [`zubtsov/pi-web-voice`](https://github.com/zubtsov/pi-web-voice) | MIT | Voice Dock reverse-proxy gateway (`:7860`), `--sandbox` bridge & Docker `sbx login` UI |
| **TinyASR Windows Binaries** | [`zubtsov/tinyasr`](https://github.com/zubtsov/tinyasr) | Apache-2.0 | Fork of [`dkaraush/tinyasr`](https://github.com/dkaraush/tinyasr) publishing MSVC x64 `tinyasr.dll` GitHub Releases |
| **Archived monorepo** | [`zubtsov/wilhelm-kuenstlich`](https://github.com/zubtsov/wilhelm-kuenstlich) | — | Original monolithic repository, now archived and modularized |

## Quick start (One-liner)

Run the full public MIT stack (`ghcr.io/zubtsov/my-pi:latest` + `host-browser-mcp` + `local-speech-server` + `pi-web-voice`) on Windows PowerShell with no git clone required:

```powershell
irm https://raw.githubusercontent.com/zubtsov/docker-sbx-my-pi/main/run.ps1 | iex
```

Pressing `Ctrl+C` or closing the PowerShell window automatically stops the sandbox (`sbx stop`), unpublishes its `pi-web` port mappings, and stops all host-side services (`host-browser-mcp`, its Chrome profile window, `local-speech-server`, and `pi-web-voice`) until the next run. Sandbox state is preserved and restarts automatically on the next launch.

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
