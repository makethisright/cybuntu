*Everything runs on CyberAcme.*

# cybuntu

An Ubuntu 26.04 image that boots `systemd` as PID 1, built for [cy](https://github.com/makethisright/cy) microVMs.

## Images

The [Dockerfile](Dockerfile) builds two targets, published to GitHub Container Registry on every push to `main`:

| Image | Target | Contents |
| --- | --- | --- |
| `ghcr.io/makethisright/cybuntu:latest` | `full` (default) | Everything in `minimal`, plus the `pi` coding agent (with web UI and `pi-endpoints`), T3 Code, `copyparty` (`~`), `~/AGENTS.md`, and `cyac` expose labels. |
| `ghcr.io/makethisright/cybuntu-minimal:latest` | `minimal` | The Ubuntu 26.04 + `systemd` dev box on its own, intended as a clean base for custom images. |

## What's included

### `minimal`

- **Init & systemd**: `/usr/local/bin/init` mounts cgroup2 if needed, sets `ip_unprivileged_port_start=0` (IPv4/IPv6), remounts `/proc/sys` read-write where required, and execs `/sbin/init`. Container-incompatible units (gettys, udev, timers, etc.) are masked; journald logs persistently; `/tmp` is not wiped at boot; `/etc/fstab` enables `x-systemd.growfs` on `/dev/vda`.
- **Login user**: `ubuntu` (UID 1000) with passwordless `sudo`, `docker` group membership, `systemd` lingering enabled, `~/.local/bin` on `PATH`, `git init.defaultBranch main`, and `xterm-ghostty` terminfo installed.
- **Tooling & runtimes**: `build-essential`, `make`, Go, Python 3 (`pip`, `pipx`, `uv`), Node.js 26, `git`, `gh`, `docker.io` (socket-activated via `docker.socket`, with `buildx` and `compose`), multi-user [Lix](https://lix.systems) (socket-activated `nix-daemon.socket`, `nix-command` and `flakes` enabled), `tmux`, `zellij`, `vim`/`neovim`/`nano`, `jq`, `ripgrep`, `sqlite3`, `htop`/`btop`, `bubblewrap`, and common networking tools (`ping` has `cap_net_raw`).
- **SSH**: Socket-activated (`ssh.socket`). Host keys are generated per box on boot (`sshd-keygen.service`), never baked into the image. Key exchange is restricted to post-quantum hybrid algorithms (`mlkem768x25519-sha256`, `sntrup761x25519-sha512`) via [cyac-sshd.conf](cyac-sshd.conf).
- **Tailscale**: `tailscaled.service` is enabled. Joins automatically if `cyac` provides a `tailscale-authkey` credential (with `--operator=ubuntu`), or manually via `sudo tailscale up`.

### `full`

Everything in `minimal`, plus:

- **`pi` coding agent** (`@earendil-works/pi-coding-agent`) and its web UI (`@makethisright/pi-web-cyac`), running at boot as a user service (`pi.service`) inside a dedicated tmux socket (`tmux -L pi attach`).
- **`pi-endpoints` extension** ([pi/pi-endpoints.ts](pi/pi-endpoints.ts)): registers OpenAI-compatible endpoints from `~/.pi/agent/endpoints.json` (preconfigured for `http://nanogpt.cyac.internal` and `http://openrouter.cyac.internal`, or injected via the `pi-endpoints` credential).
- **`copyparty`** (`copyparty.service`): serves `~` read-write over HTTP at boot, with zip/tar archive downloads and README rendering.
- **T3 Code** (`t3`): standalone binary at `/usr/local/bin/t3`. Its background user service is off by default; enable it with `cyac-t3-service`.
- **`~/AGENTS.md`**: environment notes for coding agents ([AGENTS.container.md](AGENTS.container.md)), including `.cyac.internal.` services and `/run/cyac/box.json`.

## CyberAcme (`cyac`) integration

### Labels

| Label | Value | Purpose |
| --- | --- | --- |
| `cyac.nullvoid.space/login-user` | `ubuntu` | Default login user. |
| `cyac.nullvoid.space/credential.ssh-authorized-keys` | *(description)* | Host writes SSH public keys to `/run/cyac/credentials/ssh-authorized-keys`; `cyac-ssh-keys.path` appends any new keys to `~ubuntu/.ssh/authorized_keys` (additive only). |
| `cyac.nullvoid.space/credential.tailscale-authkey` | *(description)* | Host writes an auth key to `/run/cyac/credentials/tailscale-authkey`; `cyac-tailscale-up.path` runs `tailscale up --operator=ubuntu` while `tailscaled` is logged out (`NeedsLogin`). |
| `cyac.nullvoid.space/credential.pi-endpoints` | *(description)* | Host writes endpoints JSON to `/run/cyac/credentials/pi-endpoints`; `cyac-pi-endpoints.path` updates `~ubuntu/.pi/agent/endpoints.json` when it changes (`full`). |
| `cyac.nullvoid.space/expose.pi` | `8787` | Exposes `pi.service` web UI at `pi.<box>.<root domain>` (`full`). |
| `cyac.nullvoid.space/expose.copyparty` | `8788` | Exposes `copyparty.service` (`~`) at `copyparty.<box>.<root domain>` (`full`). |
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
| `copyparty.service` | `8788` | Yes (`full`) | `~/.config/copyparty.env` (`COPYPARTY_ACCESS=r` for read-only, `COPYPARTY_ARGS` for extra `copyparty` arguments). |
| `cyac-t3-service` | `3773` | No | Run `cyac-t3-service` once to seed `~/.t3/runtime`, write `T3CODE_HOST`/`T3CODE_PORT` to `~/.t3/service.env`, and run `t3 service install`. Manage afterwards with `t3 service status\|uninstall` and `t3 update`. |

### `pi` endpoints

`~/.pi/agent/endpoints.json` maps provider IDs to OpenAI-compatible endpoints and optional model lists:

```json
{
  "nanogpt": {
    "url": "http://nanogpt.cyac.internal",
    "models": ["z-ai/glm-5.3-flash", "z-ai/glm-5.3"]
  }
}
```

- NanoGPT endpoints are queried with `models?detailed=true` to discover names, modalities, token limits, reasoning efforts, pricing, and `[sub]` / `[sub 2x]` tags.
- `models` entries can be exact IDs, `*` globs, or `{"id": "...", ...}` override objects. Omitting `models` registers every model the endpoint lists.
- Optional endpoint fields are `name`, `key` (`$VAR` or `!command`), `compat`, and `subscription`.
- The `pi-endpoints` credential writes `~/.pi/agent/endpoints.json` at boot and on change, and the running extension reloads automatically.
- Unreachable endpoints retry in the background up to once a minute. Inside `pi`, `/endpoints` re-probes immediately and `/usage` shows subscription usage.
- `pi-endpoints.ts` is symlinked from `/usr/local/share/cyac/pi/`, while `~/.pi/agent/endpoints.json` is copied from [pi/endpoints.json](pi/endpoints.json) when absent.

### Upgrading an existing home volume

If a box's `/home` volume came from an older image, run these helpers inside the box:

- `cyac-pi-links` — links `pi-endpoints.ts` to `/usr/local/share/cyac/pi/extensions/pi-endpoints.ts` (keeping any local file as `.bak`), removes any stale `endpoint-presets.json` symlink, and copies the default `endpoints.json` if missing.
- `cyac-agents-md` — copies `/usr/local/share/cyac/AGENTS.md` to `~/AGENTS.md` if absent.

## Building locally

```bash
# Build the full image
make build

# Equivalent docker build command
docker build -t ghcr.io/makethisright/cybuntu:latest .

# Build the minimal image
make build-minimal
```

Pinned tool versions can be overridden via `--build-arg`: `GH_VERSION`, `NODE_VERSION`, `ZELLIJ_VERSION`, `LIX_VERSION`, `PI_VERSION`, `PI_WEB_VERSION`, `COPYPARTY_VERSION` (with `COPYPARTY_SHA256`), and `T3_VERSION`.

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
