---
name: project-onboarding
description: Onboard an existing or new repository for agent work by drafting a project-level AGENTS.md from the repository's real files — purpose, stack, repository map, architecture boundaries, execution paths, invariants, contracts, build/test commands, quality gates derived from CI and build configuration, risks and deployment constraints. Use when asked to onboard a project, write or refresh its AGENTS.md, or document its quality gates.
---

# Project onboarding

Goal: a short, accurate project AGENTS.md that lets a fresh session work
safely in the repository. The template is `templates/AGENTS.project.md`
in this skill's directory.

## Rules

- Every fact cites the file it came from. Never invent project facts,
  business rules, owners or commands.
- What cannot be established from the repository becomes
  `TODO(confirm): <question>`; ask the user about the ones that matter.
- Invariants found only in code go under "Observed, unconfirmed", never
  under "Confirmed".
- Produce a draft in the reply. Write or overwrite AGENTS.md only when
  the user asks, and only in the repository being onboarded.
- Keep it under about 150 lines. Link to existing documents instead of
  copying them.
- Do not run commands that build, download, migrate or touch services
  while onboarding unless the user agrees; mark such commands
  "not run".

## Existing repository

The helper covers steps 2 to 4 below for the formats it parses; read the
cited files rather than trusting its classification blindly.

1. Read, if present: README, CONTRIBUTING, existing AGENTS.md or
   CLAUDE.md, `docs/` (architecture, ADRs, runbooks), GLOSSARY.md,
   CODEOWNERS.
2. Build and dependency files: Makefile, justfile, Taskfile,
   package.json scripts, go.mod / go.work, pyproject.toml tool sections,
   Cargo.toml, pom.xml / build.gradle, *.csproj, Dockerfile,
   docker-compose, Helm / Kubernetes / Terraform directories.
3. Quality configuration: CI workflows (`.github/workflows`,
   `.gitlab-ci.yml`, others), `.pre-commit-config.yaml`, linter,
   formatter and type-checker configuration, coverage or benchmark gates.
4. Contracts and generated code: OpenAPI, protobuf, GraphQL, Avro or JSON
   schemas, generator configuration (sqlc, openapi-generator, protoc,
   buf), generated directories and the command that regenerates them.
5. Data: migration directories and tool, seed and fixture data, which
   service owns which tables or topics.
6. Code structure: top-level modules with Serena
   `get_symbols_overview`; entry points (main packages, servers, workers,
   CLIs, scheduled jobs).

## Deriving quality gates

Run the bundled helper first. It only reads files: nothing in the
repository is executed.

```sh
QG=~/.pi/agent/skills/project-onboarding/scripts/quality_gates.py
python3 -I "$QG" --repo .                      # compact summary
python3 -I "$QG" --repo . --json --details     # full evidence (large; filter it)
python3 -I "$QG" --repo . --exclude 'benchmarks/*'   # skip data directories
python3 -I "$QG" --repo . --json --no-limit    # lists longer than 60 entries in full
```

For the gates of a change, pass the changed paths NUL-delimited with
`--changed-files-from0 FILE` (or `-` for stdin); `prompts/review-change.md`
has the command that collects committed, staged, unstaged and untracked
changes. `--changed-files PATH...` also works for paths typed by hand.
Never build that list with an unquoted `$(git diff ...)`: names with
spaces, tabs or newlines break.

It reports, with source file and line for each:

- **confirmed_ci**: a step a CI workflow runs (CI presence does not mean
  it blocks merging; branch protection is not in the repository).
- **confirmed_project**: a target or script the project defines
  (Makefile, package.json, Taskfile, justfile, tox, hatch, composer,
  pre-commit).
- **documented_manual**: a command found in AGENTS.md, CONTRIBUTING.md or
  similar; not verified to exist or pass.
- **inferred_candidate**: a convention of the detected tooling (for
  example `go test ./...`), not a project command.
- **recommended_missing_gates**: categories with no gate (secret
  scanning, migration checks, schema compatibility, ...). These are
  suggestions, never project commands.
- Conditions, unresolved configuration, side effects, required services
  and environment variable names (never values).
- **discovery**: `partial` with the known gaps (unread or unparsed files,
  time or size limits), or `no_known_gaps`, which is not proof that every
  gate was found.
- **truncated_lists**: total and omitted counts of every shortened list.
  `required_before_merge` and `run_for_this_change` are never shortened in
  the JSON output; the summary states how many ids it left out.
- **dependency_information** (change analysis): `single_module`, `partial`
  or `unknown`. It is never complete.

Then:

- Treat the CI order as authoritative and confirm the local equivalents
  by reading the files the helper cites.
- Do not run any discovered command while onboarding. Record each gate
  as "not run" unless the user asks you to run it; gates with side
  effects or services need an isolated environment and approval.
- Check what the helper could not see: reusable workflows, CI includes,
  Make variables, Gradle/Nox code, dynamic matrices.

## New repository

Ask for, or confirm: purpose and users, the stack (select versions with
the latest-stable-version skill and the global version policy),
deployment target, data stores, external contracts, the first business
invariants, and the quality gates to set up. Fill the template with the
answers and `TODO(confirm)` for the rest.

## Maintenance

Update the project AGENTS.md when the stack, commands, gates, boundaries
or invariants change (also required by the global AGENTS.md). Remove
statements that are no longer true rather than adding exceptions.
