# Skill provenance

## Matt Pocock skills (github.com/mattpocock/skills)

- Upstream: https://github.com/mattpocock/skills (MIT, © 2026 Matt Pocock)
- Originally installed: 2026-11-01 from commit `4ae2317` (2026-10-31), flat layout.
- Synced to upstream HEAD: 2026-12-15 from commit `4cf254e` (2026-12-15,
  "Rename the chief-of-staff skill to ea").
- Sync method: category dirs (`engineering/`, `productivity/`, `in-progress/`,
  `misc/`) flattened into this directory; each skill is byte-identical to its
  upstream counterpart at the pinned commit.
- Pre-sync backup: `~/.agents/skills-backup/pre-sync-20261215T234818Z`.
- Rename applied: `chief-of-staff` → `ea` (upstream #1612).

### Skills synced at 4cf254e (37)

engineering: ask-matt, code-review, codebase-design, diagnosing-bugs,
domain-modeling, grill-with-docs, implement, implement-spec,
improve-codebase-architecture, pr, prototype, research, retro,
setup-matt-pocock-skills, tdd, to-spec, to-tickets, triage, wayfinder, wizard
productivity: grilling, grill-me, handoff, teach, to-questionnaire, wait-what,
writing-for-agents
in-progress: claude-handoff, ea, loop-me, setup-ts-deep-modules,
writing-beats, writing-fragments, writing-shape
misc: git-guardrails-claude-code, migrate-to-shoehorn, scaffold-exercises

### Deliberately NOT installed (new upstream at 4cf254e)

- `in-progress/software-factory` — factory-design vocabulary; niche for this
  environment. Re-evaluate if an agent-factory effort starts.
- `in-progress/perfect-docs` — docs-site target state; no docs-site repos yet.

### Upstream removal noted

- `setup-pre-commit` was removed upstream (#1602, 2026-12-14) but is kept here:
  it predates the removal locally and is still referenced by the Husky workflow.

## Local-only skills (not from mattpocock/skills)

find-skills, go-engineering, image-ocr, impact-analysis, infra-validate,
reverse-engineer-anything, session-recall, setup-pre-commit, task-workflow,
ui-verify — authored locally; update by hand.

## Exclusion rules (settings.json `skills`)

`-@HOME@/.agents/skills/tdd`, `-@HOME@/.agents/skills/git-guardrails-claude-code`,
`-@HOME@/.agents/skills/scaffold-exercises`, `-@HOME@/.agents/skills/find-skills`
— excluded from Pi discovery; contents still synced for manual use.

## Refresh procedure

```sh
git clone https://github.com/mattpocock/skills /tmp/mp-skills
cd /tmp/mp-skills && git rev-parse HEAD   # record the commit
# then re-run the sync (category dirs -> flat), diff-verify, and update this file
```

## Local changes (2026-12-16)

Added `disable-model-invocation: true` (manual `/skill:name` only) to `diagnosing-bugs`,
`code-review`, `research`, `setup-pre-commit` and `task-workflow`: they overlap
systematic-debugging, /review-change and the global AGENTS.md, or need agent roles Pi lacks.
A re-sync from upstream overwrites this; re-apply it.

## Local changes (2026-12-17)

Also made manual-only, as too specialized for automatic selection: `writing-for-agents`, `wizard`,
`migrate-to-shoehorn`, `domain-modeling`, `grilling`, `reverse-engineer-anything`,
`session-recall`, `image-ocr`, `prototype`, `pr`, `codebase-design`.
