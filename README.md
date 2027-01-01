# Pi Engineering Guardrails

The [Pi coding agent](https://github.com/earendil-works/pi) setup I use every day: global engineering rules, guard extensions, skills, agent roles, prompts, launchers, a sandbox, safe updates and a compatibility suite.

`home/` mirrors a home directory. The files are the ones in use, with secrets removed and machine paths replaced by placeholders. It is one person's configuration, built for Linux and local models. It does not guarantee correct work and does not replace review.

## What is included

| Path under `home/` | Contents |
| --- | --- |
| `.pi/agent/AGENTS.md` | Global engineering rules: decisions, risk tiers, root cause, verification, review, safety |
| `.pi/agent/extensions/` | `decision-latch`, `compaction-guard`, `project-ledger`, `loop-guard`, `output-cap`, `static-review-guard`, `untrusted-config-guard`, `serena-langsync`, `verification-evidence` (disabled in `settings.json`) |
| `.pi/agent/skills/` | `critical-change`, `project-onboarding`, `latest-stable-version`, `security-audit`, and on-request wrappers for Superpowers skills |
| `.pi/agent/agents/`, `prompts/` | `reviewer`, `static-reviewer`, `worker` roles; plan, review, onboarding and recovery prompts |
| `.pi/agent/*.json` | Settings, local model providers, MCP servers, web search and subagent limits |
| `.pi/agent/compat/`, `docs/` | Compatibility suite for new Pi releases; update and evaluation notes |
| `.pi/agent/patches/`, `npm/` | Pinned packages and the one local `remote-pi` patch |
| `.local/bin/` | `pi-bash-capped` (memory and time limits), `pi-sandbox`, `pi-static`, `pi-restricted`, `pi-safe-update`, `pi-config`, `pi-onboard`, `pi-recall`, `serena-langsync` |
| `.agents/skills/` | Additional engineering skills; see `PROVENANCE.md` |
| `.pi/services/searxng/` | Loopback-only search backend for `web_search` |
| `ai-coding-env/templates/`, `.serena/`, `.config/systemd/`, `.pi/remote*` | Project templates, Serena settings, optional phone relay |

See [architecture and workflow](docs/architecture.md), [installation](docs/installation.md) and [what is left out](docs/exclusions.md).

## Quick start

```sh
git clone https://github.com/akynte/pi-engineering-guardrails
cd pi-engineering-guardrails
node install.mjs --dry-run
node install.mjs --deps --config-repo
```

Read the code first: extensions and scripts run with your permissions. See [SECURITY.md](SECURITY.md).

## License

My own files are MIT. Third-party files keep their licenses; see [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md).
