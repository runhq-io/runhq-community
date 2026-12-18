# Installing RunHQ Community

RunHQ Community runs on one machine — your laptop, a workstation or a server you
control. Pick a route:

| Route | Best for | Isolation |
|---|---|---|
| [Docker / Podman compose](#docker-or-podman-compose-recommended) | everyone; servers | agents run inside the container |
| [Native on Linux or macOS](#native-linux-and-macos) | developing RunHQ itself; agents need your host toolchain | the built-in sandbox (bubblewrap on Linux, Seatbelt on macOS) |
| [Windows](#windows-wsl2) | Windows 10/11 | via WSL2 (native Windows is not supported) |

Whatever the route, RunHQ listens on **127.0.0.1 only** by default and every request —
including the WebSocket — must be signed in.

## Docker or Podman compose (recommended)

Requirements: Docker Engine 24+ with the compose plugin, or Podman 4.7+ with
`podman compose`.

```sh
git clone https://github.com/runhq-io/runhq.git && cd runhq
docker compose -f docker/compose.yaml up -d --build
docker compose -f docker/compose.yaml logs runhq
```

The log prints a **one-time sign-in link** (`http://127.0.0.1:3001/?token=…`). Open it:
RunHQ exchanges the token for a session cookie and removes it from the address bar.
The owner token is stored in the data volume (`/data/owner-token`, mode 0600); to sign
in again from a new browser, read it with
`docker compose -f docker/compose.yaml exec runhq cat /data/owner-token`.

What the compose file does:

- builds the image from `docker/Dockerfile` (non-root user `runhq`, UID 10001);
- publishes port 3001 on `127.0.0.1` only (another port: `RUNHQ_PORT=8080 docker compose …`),
  and tells the server so (`RUNHQ_PUBLISHED_AT`): inside the container it listens on
  every interface, which it refuses without TLS unless only a host-loopback publish
  reaches it;
- mounts a named volume `runhq-data` at `/data` for everything RunHQ stores: database,
  projects, worktrees, attachments, coder CLI logins;
- runs with a read-only root filesystem, `tmpfs` `/tmp`, all Linux capabilities
  dropped and `no-new-privileges`.

Coder CLIs (Claude Code, Codex) are not bundled. Install them from the RunHQ terminal
(`npm install -g @anthropic-ai/claude-code`, `npm install -g @openai/codex`); they go
to `/data/npm-global` and survive upgrades. Sign in to them from RunHQ.

Upgrade: `git pull && docker compose -f docker/compose.yaml up -d --build`. Back up:
stop the stack and copy the `runhq-data` volume
(`docker run --rm -v runhq_runhq-data:/data -v "$PWD":/backup busybox tar czf /backup/runhq-data.tgz -C /data .`).

**Docker Desktop licensing.** Docker Desktop is free for personal use, education,
non-commercial open-source projects and small businesses, but requires a paid
subscription for larger companies (check Docker's current terms). Docker Engine on
Linux, Podman, Podman Desktop, Colima and Rancher Desktop are free alternatives that
run the same compose file.

## Native Linux and macOS

Requirements: Node.js 22+, pnpm 9 (`corepack enable`), git; on Linux also
`bubblewrap` for the agent sandbox; build tools for native modules
(`python3 make g++` / Xcode Command Line Tools).

```sh
git clone https://github.com/runhq-io/runhq.git && cd runhq
pnpm install --frozen-lockfile
pnpm build
pnpm --filter @runhq/server start
```

Data lives in `$DATA_DIR` (default: `~/.local/share/runhq` on Linux,
`~/Library/Application Support/runhq` on macOS). Run it as a service with systemd
(`Restart=on-failure`, `User=` your account) or launchd.

Configuration (environment variables):

| Variable | Default | Meaning |
|---|---|---|
| `HOST` | `127.0.0.1` | bind address — see below before changing it |
| `PORT` | `3001` | HTTP/WebSocket port |
| `DATA_DIR` | per-OS user data dir | where RunHQ keeps its database and projects |
| `PROJECT_BASE_DIR` | `$DATA_DIR/projects` | where new projects' folders are made (Docker: `/data/projects`) |

`npx runhq` (no clone needed) is planned for a later release.

## Windows (WSL2)

Native Windows is not supported: RunHQ's agents, terminals and sandbox rely on a
POSIX environment. Use WSL2:

1. `wsl --install -d Ubuntu` (PowerShell as administrator), reboot, open Ubuntu.
2. Follow either the Docker route (Docker Engine inside WSL2, or Docker Desktop /
   Podman Desktop with WSL2 integration) or the native Linux route inside Ubuntu.
3. Keep your projects in the Linux filesystem (`~/…`), not `/mnt/c` — it is much faster
   and keeps Linux permissions.

Windows browsers reach WSL2's `127.0.0.1:3001` through WSL's localhost forwarding.

## Exposing RunHQ beyond this machine

RunHQ gives whoever signs in a terminal on the machine. Never publish it on a network
without TLS and accounts:

- RunHQ refuses to listen on a non-loopback address without TLS configured.
- Keep the container's port on `127.0.0.1` and put a reverse proxy in front of it.

**Tailscale (simplest for personal use).** Install Tailscale on the host, then
`tailscale serve --bg 3001`: RunHQ is reachable at `https://<machine>.<tailnet>.ts.net`
from your own devices only, with a valid certificate and no open ports.

**Caddy (public hostname with automatic HTTPS).**

```caddyfile
runhq.your-domain.example {
	reverse_proxy 127.0.0.1:3001
}
```

Caddy obtains and renews the certificate and proxies WebSockets. Add the public
hostname to RunHQ's allowed hosts in *Settings › Server* so its `Host`/`Origin` checks
accept it, and create accounts for each person — do not share the owner token.

Any other TLS-terminating proxy (nginx, Traefik) works the same way: forward
`Upgrade`/`Connection` headers for WebSockets and keep RunHQ itself on loopback.

## Uninstall

Docker: `docker compose -f docker/compose.yaml down` (add `-v` to delete the data
volume). Native: stop the service and delete the clone and `$DATA_DIR`.
