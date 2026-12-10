*Everything runs on CyberAcme.*

# cybuntu

An Ubuntu 26.04 image that boots `systemd` as PID 1, built for [cy](https://github.com/makethisright/cy) microVMs.

## Images

The [Dockerfile](Dockerfile) builds two targets, published to GitHub Container Registry on every push to `main`:

| Image | Target | Contents |
| --- | --- | --- |
| `ghcr.io/makethisright/cybuntu:latest` | `full` (default) | Everything in `minimal`, plus the `pi` coding agent (with web UI and `pi-endpoints`), T3 Code, `miniserve` (`~/public`), `~/AGENTS.md`, and `cyac` expose labels. |
| `ghcr.io/makethisright/cybuntu-minimal:latest` | `minimal` | The Ubuntu 26.04 + `systemd` dev box on its own, intended as a clean base for custom images. |

## What's included

### `minimal`

- **Init & systemd**: `/usr/local/bin/init` mounts cgroup2 if needed, sets `ip_unprivileged_port_start=0` (IPv4/IPv6), remounts `/proc/sys` read-write where required, and execs `/sbin/init`. Container-incompatible units (gettys, udev, timers, etc.) are masked; journald logs persistently; `/tmp` is not wiped at boot; `/etc/fstab` enables `x-systemd.growfs` on `/dev/vda`.
- **Login user**: `ubuntu` (UID 1000) with passwordless `sudo`, `docker` group membership, `systemd` lingering enabled, `~/.local/bin` on `PATH`, `git init.defaultBranch main`, and `xterm-ghostty` terminfo installed.
- **Tooling & runtimes**: `build-essential`, `make`, Go, Python 3 (`pip`, `pipx`, `uv`), Node.js 24, `git`, `gh`, `docker.io` (socket-activated via `docker.socket`, with `buildx` and `compose`), multi-user [Lix](https://lix.systems) (socket-activated `nix-daemon.socket`, `nix-command` and `flakes` enabled), `tmux`, `zellij`, `vim`/`neovim`/`nano`, `jq`, `ripgrep`, `sqlite3`, `htop`/`btop`, `bubblewrap`, and common networking tools (`ping` has `cap_net_raw`).
- **SSH**: Socket-activated (`ssh.socket`). Host keys are generated per box on boot (`sshd-keygen.service`), never baked into the image. Key exchange is restricted to post-quantum hybrid algorithms (`mlkem768x25519-sha256`, `sntrup761x25519-sha512`) via [cyac-sshd.conf](cyac-sshd.conf).
- **Tailscale**: `tailscaled.service` is enabled. Joins automatically if `cyac` provides a `tailscale-authkey` credential, or manually via `sudo tailscale up`.

### `full`

Everything in `minimal`, plus:

- **`pi` coding agent** (`@earendil-works/pi-coding-agent`) and its web UI (`@containmentzone/pi-web-cyac`), running at boot as a user service (`pi.service`) inside a dedicated tmux socket (`tmux -L pi attach`).
- **`pi-endpoints` extension** ([pi-endpoints.ts](pi-endpoints.ts)): discovers models from OpenAI-compatible endpoints listed in `~/.pi/agent/endpoints` (preconfigured for `http://nanogpt.cyac.internal` and `http://openrouter.cyac.internal`).
- **`miniserve`** (`cyac-public.service`): serves `~/public` read-only over HTTP at boot, with tar.gz archive downloads and README rendering.
- **T3 Code** (`t3`): standalone binary at `/usr/local/bin/t3`. Its background user service is off by default; enable it with `cyac-t3-service`.
- **`~/AGENTS.md`**: environment notes for coding agents ([AGENTS.container.md](AGENTS.container.md)), including `.cyac.internal.` services and `/run/cyac/box.json`.

## CyberAcme (`cyac`) integration

### Labels

| Label | Value | Purpose |
| --- | --- | --- |
| `cyac.nullvoid.space/login-user` | `ubuntu` | Default login user. |
| `cyac.nullvoid.space/credential.ssh-authorized-keys` | *(description)* | Host writes SSH public keys to `/run/cyac/credentials/ssh-authorized-keys`; `cyac-ssh-keys.path` appends any new keys to `~ubuntu/.ssh/authorized_keys` (additive only). |
| `cyac.nullvoid.space/credential.tailscale-authkey` | *(description)* | Host writes an auth key to `/run/cyac/credentials/tailscale-authkey`; `cyac-tailscale-up.path` runs `tailscale up` while `tailscaled` is logged out (`NeedsLogin`). |
| `cyac.nullvoid.space/expose.pi` | `8787` | Exposes `pi.service` web UI at `pi.<box>.<root domain>` (`full`). |
| `cyac.nullvoid.space/expose.public` | `8788` | Exposes `cyac-public.service` (`~/public`) at `public.<box>.<root domain>` (`full`). |
| `cyac.nullvoid.space/expose.t3` | `3773` | Exposes T3 Code at `t3.<box>.<root domain>` once enabled with `cyac-t3-service` (`full`). |

### Persistent volumes

The `minimal` stage declares `VOLUME` entries for state that outlives image upgrades:

```text
/home
/root
/var/log
/var/lib/tailscale
/var/lib/docker
/var/lib/containerd
/nix
```

When a box moves to a newer image, its root filesystem is replaced while these volumes persist (seeded from the image only on first boot). Note that `/nix` is seeded once; upgrade Lix itself in-place via `lix.systems/install`.

### Services & configuration

All user services run under `ubuntu`'s lingering user manager (`systemctl --user`) and bind `0.0.0.0` so the `cyac` proxy can reach them inside the isolated microVM.

| Service / Command | Port | Enabled by default | Override file / Notes |
| --- | --- | --- | --- |
| `pi.service` | `8787` | Yes (`full`) | `~/.config/pi-web.env` (e.g. `PI_WEB_HOST=127.0.0.1`). Attach to TUI with `tmux -L pi attach`. |
| `cyac-public.service` | `8788` | Yes (`full`) | `~/.config/cyac-public.env` (`MINISERVE_*` vars, e.g. `MINISERVE_ALLOWED_UPLOAD_DIR=/`). |
| `cyac-t3-service` | `3773` | No | Run `cyac-t3-service` once to seed `~/.t3/runtime`, write `T3CODE_HOST`/`T3CODE_PORT` to `~/.t3/service.env`, and run `t3 service install`. Manage afterwards with `t3 service status\|uninstall` and `t3 update`. |

### `pi` endpoints

`~/.pi/agent/endpoints` lists OpenAI-compatible endpoints (usually `cyac-inject` proxies on `.cyac.internal.` that inject real API keys on egress):

```text
[name] <base URL> [key=<api key>] [models=<pattern>,...]
```

- Endpoints matching a provider ID in [endpoint-presets.json](endpoint-presets.json) (`nanogpt`, `openrouter`) use that preset's curated model list, metadata, and `compat` settings.
- Unreachable endpoints at boot retry in the background (backing off to once a minute).
- Inside `pi`, use `/endpoints` to re-probe immediately, `/usage` to view subscription usage (where supported), and `/reload` after editing `~/.pi/agent/endpoints`.
- `pi-endpoints.ts` and `endpoint-presets.json` are symlinked into `~/.pi/agent/` from `/usr/local/share/cyac/pi/` so image upgrades update them automatically, while `~/.pi/agent/endpoints` is a user-owned copy.

### Upgrading an existing home volume

If a box's `/home` volume came from an older image, run these helpers inside the box:

- `cyac-pi-links` — replaces old copies of `pi-endpoints.ts` and `endpoint-presets.json` with symlinks to `/usr/local/share/cyac/pi/` (keeping originals as `.bak`) and copies the default `endpoints` file if missing.
- `cyac-agents-md` — copies `/usr/local/share/cyac/AGENTS.md` to `~/AGENTS.md` if absent.

## Building locally

Building the `full` image installs `@containmentzone/pi-web-cyac` from GitHub Packages, which requires a GitHub token with `read:packages` passed as the BuildKit secret `npm_token`. The token is only mounted into a tmpfs during the build and never lands in any layer or log.

```bash
# Build the full image (defaults NPM_TOKEN to `gh auth token`)
make build

# Or explicitly pass a token with read:packages
NPM_TOKEN=ghp_... make build

# Equivalent docker build command
docker build --secret id=npm_token,env=NPM_TOKEN -t ghcr.io/makethisright/cybuntu:latest .

# Build the minimal image (no npm_token required)
make build-minimal
```

In GitHub Actions ([.github/workflows/image.yml](.github/workflows/image.yml)), `npm_token` uses `secrets.PACKAGES_TOKEN` if set and falls back to `secrets.GITHUB_TOKEN`.

Pinned tool versions can be overridden via `--build-arg`: `GH_VERSION`, `NODE_VERSION`, `ZELLIJ_VERSION`, `LIX_VERSION`, `PI_VERSION`, `PI_WEB_VERSION`, `MINISERVE_VERSION`, and `T3_VERSION`.

### Running locally with Docker

```bash
# Boot systemd interactively (detach with Ctrl-P Ctrl-Q)
make run

# Start a shell without booting systemd
make run-bash
```

### Extending `cybuntu-minimal`

When building a custom image `FROM ghcr.io/makethisright/cybuntu-minimal:latest`:

- Build with BuildKit so changes written under declared `VOLUME` paths are preserved.
- If you install packages with `apt-get`, empty `/etc/machine-id` again at the end of your Dockerfile (`RUN : > /etc/machine-id`) so each box generates its own machine ID on first boot instead of sharing one or triggering systemd unit presets.

## License

Apache License 2.0 — see [LICENSE](LICENSE).
