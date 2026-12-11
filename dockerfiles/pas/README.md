# PAS docker deployment

In-repo deployment for the pi-agent-studio pair (PAEP-0009 + PAEP-0010). One
container = one deployment; the container runs the CLI's `daemon` subcommand as
its entrypoint, which bootstraps the stack from the code root and supervises it.
Volatile state lives in the four XDG homes (backed by named volumes); the code
root is `PI_STUDIO_APP_DIR`.

## Files

- `Dockerfile` — three stages on the shared workspace base image (`base`,
  provided as a build context by the runner — see below):
  - `pas-base`: the four XDG product homes pre-created for `linuxbrew`;
  - `dev`: `FROM devbase` — the runner's browser tier (Playwright chromium,
    the workspace's single `^1.64.1` pin, with the apt libs) — plus the XDG
    homes; this is the cockpit image and the family the `sf-dev-*` sandbox
    images build on;
  - `deploy` (default target): bakes the pair — `npm ci` per lockfile for
    StudioFramework and pi-agent-studio, sources copied, `npm run build` — with
    `PI_STUDIO_APP_DIR=/app`, `PI_STUDIO_SERVE=dist` (the backend-only serve
    mode: the backend serves the built `dist/` on the web port, no vite),
    `EXPOSE 17000` and
    `CMD ["node", "bin/pi-agent-studio.mjs", "daemon"]`.
- `cockpit.compose.yml` — the cockpit flavor as an image-tag reference
  (`sf-pas-dev:latest`): the workspace bind mount
  (`PI_STUDIO_APP_DIR=/workspace/sf`), the docker socket + `DOCKER_GID` (the
  `env` tool's sandboxes), `STUDIO_BOX=cockpit`.
- `deploy.compose.yml` — the deploy flavor as an image-tag reference
  (`sf-pas-deploy:latest`): no workspace/socket mounts, `PI_STUDIO_SERVE: dist`
  in the environment.

The shared images and the multi-service compose that wires them live at the
workspace root next to this repo (`docker-compose.yml` + `dockerfiles/base` +
`dockerfiles/devbase`): `sf-base` (debian:trixie-slim + the current-tool
channels — node, docker CLI, rustup, uv) is the layer every service builds
`FROM`; `sf-dev-base` adds the Playwright browsers for the dev family
(suite-running images only — the deploy appliance stays browser-free). Builds
are wired there; these compose files are run references.

## Build

The canonical build path is the workspace runner — from the workspace root
(the folder containing this repo, where `docker-compose.yml` and
`dockerfiles/base` live):

```sh
docker compose build pas
docker compose build --no-cache base && docker compose build pas
docker build -t sf-pas-deploy:latest -f pi-agent-studio/dockerfiles/pas/Dockerfile --build-context base=dockerfiles/base --build-context sf=StudioFramework pi-agent-studio
```

Standalone from a pair checkout (build the base first — `docker build -t
sf-base:latest <workspace-root>/dockerfiles/base`):

```sh
docker build --target dev -t sf-pas-dev:latest -f dockerfiles/pas/Dockerfile --build-context base=docker-image://sf-base:latest --build-context devbase=docker-image://sf-dev-base:latest .
docker build -t sf-pas-deploy:latest -f dockerfiles/pas/Dockerfile --build-context base=docker-image://sf-base:latest --build-context sf=../StudioFramework .
```

Validate before use:
`docker compose -f dockerfiles/pas/<flavor>.compose.yml config -q` (the
flavor files are image-tag references — build through the runner first).

## Run

Cockpit — serves the live workspace; agents inside edit the very code the
daemon serves and hot-restart through the CLI:

```sh
export WORKSPACE_HOST_DIR=/abs/path/to/dir-containing-sf
export DOCKER_GID=$(stat -c %g /var/run/docker.sock)
docker compose -f dockerfiles/pas/cockpit.compose.yml up -d
```

(On this machine the live values live in `/workspace/ai_bench/.env`.)

Deploy — the baked appliance; updates ship as a new image:

```sh
docker compose -f dockerfiles/pas/deploy.compose.yml up -d
```

Both flavors share the contract: `init: true`, `restart: unless-stopped`,
`mem_limit: 8g`, `stop_grace_period: 90s` (the daemon's graceful drain needs
up to ~70s; docker's 10s default would degrade SIGTERM to SIGKILL), ports
`17000:17000`, healthcheck `curl -sf http://127.0.0.1:17000/api/health`
(60s start period) — it goes red when the stack leaves the web port
unhealthy, including the daemon's gave-up state. Serve mode resolves
`PI_STUDIO_SERVE` env > settings `serve` > `source`: the cockpit runs
`source` (vite serves the mounted workspace), the deploy flavor runs `dist`
(the backend serves the baked `dist/` on the web port; no vite service
exists — `status/restart/down web` refuse naming the mode). The `daemon`
subcommand is the compose entrypoint for both flavors (PAEP-0009).

## State volumes

Named volumes per flavor mount the four XDG homes (PAEP-0010). The image
pre-creates them for `linuxbrew`, so empty named volumes inherit that ownership
on first use. Deploy volumes carry the `pas-deploy-` prefix.

| volume | mount | holds |
|:---|:---|:---|
| `pas-config` | `/home/linuxbrew/.config/pi-agent-studio` | `settings.json`, `agent/` SDK profile (`auth.json`, models, prompts) |
| `pas-data` | `/home/linuxbrew/.local/share/pi-agent-studio` | sessions, `studio.db` journal, spill, forum store |
| `pas-state` | `/home/linuxbrew/.local/state/pi-agent-studio` | service logs, `audit.log`, pidfiles, `daemon-status.json` |
| `pas-cache` | `/home/linuxbrew/.cache/pi-agent-studio` | ephemera |

## Cutover from the ai_bench pas service

1. Build the image (above).
2. Stop the old container: `docker rm -f pas` — it owns the container name and
   host port 17000. Retire the `pas:` service (and its `base`/`sf` build
   pieces) from `/workspace/ai_bench/docker-compose.yml` when the owner
   enacts the cutover.
3. One-time state migration — the old single-root volume
   (`ai_bench_ai_bench-pas_data`, mounted at the legacy
   `/home/linuxbrew/.pi-agent-studio`) moves to the XDG homes. Run the copy
   with the old volume and the new volumes mounted, using the workspace CLI
   (cockpit) or the baked CLI (deploy — same command, workspace mount and
   `--workdir` dropped):

   ```sh
   docker run --rm \
     -v ai_bench_ai_bench-pas_data:/home/linuxbrew/.pi-agent-studio \
     -v pas-config:/home/linuxbrew/.config/pi-agent-studio \
     -v pas-data:/home/linuxbrew/.local/share/pi-agent-studio \
     -v pas-state:/home/linuxbrew/.local/state/pi-agent-studio \
     -v pas-cache:/home/linuxbrew/.cache/pi-agent-studio \
     -v ${WORKSPACE_HOST_DIR}:/workspace \
     --workdir /workspace/sf/pi-agent-studio \
     sf-pas-dev:latest \
     node bin/pi-agent-studio.mjs migrate-layout --yes
   ```

   The copy is idempotent, never overwrites the journal, and carries
   `auth.json` (API keys), sessions and the forum store along. Skip the step
   when starting from empty state.
4. `docker compose -f dockerfiles/pas/cockpit.compose.yml up -d` — the
   healthcheck turns green once the daemon has the stack up. First boot may
   run `npm ci` when `node_modules` is missing; that takes minutes, so the
   healthcheck goes red past the 60s start period and self-heals when the
   daemon finishes — red-then-green on first boot is expected, not a
   failure.
5. Hot restarts from inside the container:
   `docker exec pas node bin/pi-agent-studio.mjs restart backend|web` — the
   drain-restart covenant, detached finisher included; the requesting agent
   may die mid-restart. Container-level restart is `docker restart pas`
   (SIGTERM → the daemon drains the stack and exits 0). The old compose
   `command:` shell loop and the `docker exec … pkill -f` hot-reboot procedure
   are retired with the ai_bench service.
