# Project guide for the coding agent

<!-- Keep this file short (it is loaded into every prompt). Put long material in docs/ and link it. -->

## What this is
(one paragraph: purpose, main services, repos that belong together)

## Repositories / modules
- `services/<name>` — Go service, owns topic `...`, exposes `/v1/...`
- `web/` — Next.js app
- Related repos on disk: `../<other-repo>` (searchable with `rg`; register in Serena if symbol navigation is needed)

## How to build and test
- Go: `go test -race ./...` per module (go.work at root)
- Web: `cd web && npm run typecheck && npm test`
- Lint: `golangci-lint run ./...`

## Conventions and constraints
- Shared events live in `<module>`; changes must be backward compatible (see docs/adr/).
- (auth model, error handling, logging, feature flags…)

## Working rules
- For anything beyond a small edit, keep `.pi/ledger/TASK.md` current. For significant changes, load the critical-change skill.
- Before changing interfaces, APIs, events, schemas or infra, run `/skill:impact-analysis`.
- Never run `tofu apply`, `kubectl apply` (non-dry-run), `helm upgrade`, or any cloud-mutating command without explicit approval in this conversation.
- Record architectural decisions in `docs/adr/` and durable project facts with Serena `write_memory`.
