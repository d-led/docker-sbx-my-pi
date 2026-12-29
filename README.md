# docker-sbx-my-pi

Minimal personal [Docker Sandbox Kit v3](https://docs.docker.com/ai/sandboxes/) (`kind: set`) for running the **Pi coding agent** inside an isolated Docker Sandbox.

- **OCI image:** `ghcr.io/zubtsov/my-pi`
- **Base workload:** [`docker.io/sbx/pi`](https://hub.docker.com/r/sbx/pi) (Docker Hardened Images / Debian 13 `trixie`)
- **License:** [MIT](LICENSE)

At this stage this repository defines only the base `my-pi` kit set. Custom extensions, MCP servers, and tool components will be layered in as `kind: mixin` references in [`set.yaml`](set.yaml) as they are split into separate repositories.

## What `docker.io/sbx/pi` provides

- Docker Hardened Images / Debian 13 (`trixie`) running as non-root `agent` (`uid=1000`, `sudo`, `docker`)
- Preinstalled: `pi` (`@earendil-works/pi-coding-agent`), `node`, `npm`, `git`, `curl`, `jq`, `rg`, `fd`, `docker` CLI (Docker-in-Sandbox), `/opt/pi-sessions`, clipboard bridge, `xdg-open`
- Not included by default: `python3`, `uv` (add via a mixin when needed)

## Usage

Run directly from the published kit set:

```bash
sbx run ghcr.io/zubtsov/my-pi:latest /path/to/your/workspace
```

Or create a named sandbox:

```bash
sbx create --name pi-my-project ghcr.io/zubtsov/my-pi:latest /path/to/your/workspace
sbx exec -it pi-my-project bash
```

> If you prefer Docker Hub, you can build and push the same `set.yaml` to `docker.io/zubtsov/my-pi`.

## Local validation & build

Validate the kit descriptor locally:

```bash
sbx kit validate .
```

Build and push using Docker Buildx (requires Docker Desktop / daemon running):

```bash
docker buildx build . -f ./set.yaml -t ghcr.io/zubtsov/my-pi:0.1.0 --push
```

> On GitHub, [`.github/workflows/publish.yml`](.github/workflows/publish.yml) automatically builds PRs and publishes `ghcr.io/zubtsov/my-pi` on pushes to `main` and `v*` tags.

## Extending with mixins

To add an extension, tool, or MCP server later, append its published `kind: mixin` reference under `kits:` in [`set.yaml`](set.yaml) and bump `version`:

```yaml
kits:
  - ref: docker.io/sbx/pi:latest
  - ref: ghcr.io/zubtsov/<mixin-name>:0.1.0
```
