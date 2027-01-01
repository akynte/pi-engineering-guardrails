---
name: task-workflow
description: Discover → Analyze → Plan → Implement → Verify → Persist workflow for non-trivial engineering tasks (multi-file, multi-service, or multi-session). Includes the durable task ledger (.pi/ledger/TASK.md) rules. Not for one-line edits.
disable-model-invocation: true
---

# Task workflow (adaptive)

Scale effort to the task. A one-file edit: just do it and run the relevant test. Anything touching
more than ~3 files, more than one service/repo, a shared contract (API, Kafka event, DB schema,
Go interface), or likely to span sessions: follow all six phases.

## 1. Discover
- Locate the code with targeted tools: `rg`, Serena `find_symbol` / `get_symbols_overview`, `find_referencing_symbols`.
- Read only the symbols/files you need. Never dump whole directories into context.
- Check existing knowledge first: `.pi/ledger/TASK.md`, `docs/adr/`, Serena `list_memories`/`read_memory`.

## 2. Analyze (impact)
- Load `/skill:impact-analysis` for any change to an interface, API, event, schema, migration or infra.
- Separate **confirmed** relationships (tool evidence: references, compiler, grep hits) from **uncertain** ones (dynamic dispatch, reflection, string-built topic names, config-driven wiring). Say which is which.

## 3. Plan
- Write the plan into `.pi/ledger/TASK.md` (create it: `/ledger init` or copy the template) with ordered, checkable steps.
- Use the `todo` tool for the live list when the task has 3+ steps.
- Before new behavior, follow `~/.pi/agent/skills/critical-change/references/decision-sweep.md`. Ask its open decisions with ask_user_question; do not implement on an assumed answer.

## 4. Implement
- Small, coherent increments; keep shared contracts backward compatible unless told otherwise.
- Update the ledger `Done` / `Files changed` sections as you go (not only at the end).

## 5. Verify
- Go: `gofmt -l`, `go vet ./...`, `go test -race ./...` in each affected module; `golangci-lint run` if configured; `staticcheck ./...`.
- TypeScript: `npm run typecheck` (or `tsc --noEmit`), lint, then UI check via `/skill:ui-verify` when UI changed.
- Infra: `/skill:infra-validate`.
- Recheck for missed dependencies: rerun the reference search from phase 2 on the final symbol names.

## 6. Persist
- Finalize `.pi/ledger/TASK.md`: Done, Files changed, Commits, Tests run, Risks, Next steps.
- Record durable discoveries (architecture facts, gotchas) with Serena `write_memory` (one topic per memory) and architectural decisions as `docs/adr/NNNN-title.md`.
- Finish with a concise engineering report: what changed, evidence of verification, unresolved risks, what you could NOT verify.

## Compaction / restart recovery
After a compaction or on resume, the project-ledger extension shows TASK.md. Reconcile it with
`git status`, `git log --oneline -10`, and the latest file in `.pi/ledger/checkpoints/` before
continuing. Do not assume the summary is complete; verify against the repository.
