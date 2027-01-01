# Installation

## Prerequisites

| Needed | Version used | For |
| --- | --- | --- |
| Linux with a systemd user session | | memory limits, sandbox, relay unit |
| Pi, **managed install** (`~/.pi/agent/bin`, `~/.pi/agent/install`) | 1.12.0 | everything; the compatibility suite and `pi-safe-update` rely on this layout |
| Node.js inside your home directory (mise, nvm or fnm) or system-wide | 26.15.1 | `pi-sandbox` cannot see Node installed elsewhere |
| git, Python 3 | | installer, tools, skills |
| bubblewrap | 0.11.1 | `pi-sandbox` |
| [uv](https://docs.astral.sh/uv/), `serena-agent`, `pyright` | 2.1.0, 1.1.403 | Serena code intelligence; link `serena` into `~/.local/bin` |
| Docker | | optional: SearXNG, relay |
| An OpenAI-compatible model server on `127.0.0.1:8080` | | the configured local models |

`~/.local/bin` must be on `PATH`.

## Install

```sh
node install.mjs --dry-run              # list what would change
node install.mjs --deps --config-repo
```

- Existing files that differ are **kept** and listed. `--force` replaces them and saves the old ones in `~/.pi-guardrails-backup/`. If you already have a Pi `settings.json`, you need `--force` to get these settings.
- `--deps` runs `npm ci` for the extension packages, checks out Superpowers at the pinned commit and applies the `remote-pi` patch.
- `--config-repo` creates the local-only `~/.pi/config.git` used by `pi-config` and `pi-safe-update`.
- `--target DIR` installs into another directory, for inspection.

## Make it yours

- **Models** (`~/.pi/agent/models.json`, `settings.json`): these name my local Strata server and model files, which are not distributed. Point them at your own server or provider, and change `defaultModel`, `enabledModels` and `compaction.modelOverrides` to match. `apiKey` is the dummy `local`.
- **Web search**: `cd ~/.pi/services/searxng && docker compose up -d && ./check.sh`. A Brave API key, if you want one, goes in `pi-essentials.json` as `web.search.braveApiKey`.
- **MCP**: Playwright downloads `@playwright/mcp` on first use. The `rea` reverse-engineering server is disabled; it needs `npm i -g rea-agents` plus Ghidra, a JDK and the other tools named in `mcp.json`.
- **Phone relay** (optional): set `RELAY_URL` and `RELAY_BIND_IP` before installing, or edit the installed files. Build the `remote-pi-relay:local` image from the remote-pi project. Both default to loopback.

## Verify

```sh
node ~/.pi/agent/compat/run.mjs --release-dir ~/.pi/agent/install/releases/1.12.0 --version 1.12.0
```

It uses a stub model in a disposable home. `npm test` in this repository runs the unit suites.

## Remove

Delete the installed files (the list is `find home -type f` in this repository) and restore anything from `~/.pi-guardrails-backup/`.
