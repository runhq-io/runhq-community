# RunHQ Community

RunHQ Community is the open-source, self-hosted edition of RunHQ: one HQ for your
AI coding work, running on your own machine or server.

- **Projects and jobs.** Hand a ticket to a coding agent; each job gets its own git
  worktree and branch, and you review, merge or discard the result.
- **Your coder CLIs.** Claude Code and Codex run with *your* sign-in or API key.
- **Terminal, files, git, previews on localhost, workflows, tickets, agents, chat** —
  all served from your box.
- **Bring your own model.** Anthropic, OpenAI, any OpenAI-compatible endpoint
  (Ollama, LM Studio, vLLM, OpenRouter, …) or Gemini, with your own keys. Keys are
  stored locally and sent only to the provider you configured.
- **No telemetry.** RunHQ Community does not phone home. Nothing about you, your
  code or your usage is collected.

## Quick start (Docker / Podman)

```sh
git clone https://github.com/runhq-io/runhq.git && cd runhq
docker compose -f docker/compose.yaml up -d --build
docker compose -f docker/compose.yaml logs runhq   # prints your one-time sign-in link
```

Open the sign-in link from the logs. RunHQ listens on `127.0.0.1:3001` only; to reach
it from other machines, read [Exposing RunHQ beyond this machine](docs/install.md#exposing-runhq-beyond-this-machine)
first.

Podman: `podman compose -f docker/compose.yaml up -d --build` works the same way.

## Quick start (Node.js)

Requires Node.js 22+, pnpm 9 and git.

```sh
pnpm install --frozen-lockfile
pnpm build
pnpm --filter @runhq/server start
```

`npx runhq` is planned; see [docs/install.md](docs/install.md) for every supported
route (Linux, macOS, Windows via WSL2) and configuration.

## Repository layout

| Path | What |
|---|---|
| `server/` | The RunHQ server (`src/main.community.ts` is the entry point) |
| `client/` | The web app, built with `RUNHQ_EDITION=community` |
| `packages/protocol`, `packages/shared`, `packages/runtime` | Libraries, MIT licensed |
| `packages/ui` | Shared UI code |
| `docker/` | Container image and compose file |
| `scripts/` | Repository checks: edition isolation, leak scan, licences |

## Hosted RunHQ

Want managed, always-on workspaces, remote servers, team features or the RunHQ
inference pool? [RunHQ Cloud](https://runhq.io/signup?utm_source=oss&utm_medium=readme&utm_campaign=community).
Using RunHQ Community never requires an account.

## Contributing

See [CONTRIBUTING.md](CONTRIBUTING.md). Contributions need a signed
[Contributor License Agreement](CLA.md); the CLA Assistant bot asks on your first pull request.

## Security

Please report vulnerabilities privately: see [SECURITY.md](SECURITY.md).

## License

- The application (server, client, UI) is licensed under the
  [GNU Affero General Public License v3.0 only](LICENSE).
- `packages/protocol`, `packages/shared` and `packages/runtime` are MIT licensed
  (see the `LICENSE` file in each package).
- Copyright © 2026 RunHQ Solutions Inc. Contributions are accepted under the
  [Contributor License Agreement](CLA.md).
- "RunHQ" and the RunHQ logo are trademarks and are not licensed under either
  licence; see [TRADEMARKS.md](TRADEMARKS.md).
