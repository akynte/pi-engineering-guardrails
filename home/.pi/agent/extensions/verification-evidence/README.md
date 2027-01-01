# verification-evidence

Observational verification tracking for the Pi coding agent. Records which
checks actually ran, with what result and against which workspace state, so
completion claims can be checked against evidence. Companion to the prompt
rules (verification-before-completion, `/review-change`) and the traceability
table of the critical-change skill.

## Mode

**Observational.** It never blocks a tool, never continues a run, never edits
workspace files, and runs nothing except two read-only `git` queries. Failures
of the extension itself never stop ordinary work; they are shown.

## Three separate facts

| Fact | Field | Meaning |
|---|---|---|
| Process outcome | `exitCode`, `processOutcome` | what the shell reported |
| Verification outcome | `status`, `checkSemantics` | what that says about a check |
| Requirement satisfaction | *not recorded* | an exit code cannot show it; that stays with the reviewer |

## What is recorded

Bash commands that contain a verification operation. Navigation, inspection,
version and help queries (`ls`, `git status`, `go env`, `pytest --version`) are
not recorded at all, whatever their exit code.

The program name alone establishes nothing. `logic.ts` holds a table of
supported operations with their options:

- **test** (`pytest`, `go test`, `cargo test`, `jest`, ...): also needs output that
  shows at least one executed test.
- **check** (`tsc`, `ruff check`, `go vet`, `eslint`, `prettier --check`, ...): only
  with options known to keep exit-code enforcement.
- **report** (`gofmt -l`, `prettier --write`, `semgrep` without `--error`): exit 0
  says nothing.
- **opaque** (`npm test`, `make check`, `tox`, scripts, unknown options, variable
  expansions, unrecognised environment assignments): exit 0 proves process
  success only.

| Status | When |
|---|---|
| `passed` | exit 0 of one simple *test* or *check* command, workspace observed unchanged; tests visibly executed |
| `failed` | non-zero exit of one simple command (opaque commands: cause unconfirmed) |
| `partial` | exit 0 that does not establish the check: report, opaque, compound (`&&`, `;`, newline), pipeline, no visible tests, workspace changed or not observable, argument outside the repository |
| `unknown` | hidden failures (`\|\| true`), background jobs, substitutions, groups, negation, heredocs, no exit code, non-zero exit of a compound command |
| `skipped` | the runner executed no test, or the check reported that it found no files |
| `interrupted` | aborted, or exit 124/130/137/143 (time limit, signal, memory limit) |
| `blocked` | the call never ran, or exit 126/127 |

The shell scanner is not an interpreter. Syntax it does not understand is never
a pass.

## Fingerprint and freshness

A fingerprint is taken before and after each verification command, each time
from the workspace itself, never from a cache. The record stores the one taken
**after** the command; if the two differ or cannot be compared, the result is
at most `partial`.

It covers HEAD, every changed and untracked file (status, path and content;
NUL-delimited `git status --porcelain=v2 --untracked-files=all`), and root
manifests, lockfiles, `*.config.*`, `tsconfig*.json` and GitHub workflows, also
when Git ignores them.

`complete: true` is set only when all of that was read in full. Otherwise
`incompleteReason` says why: Git failed or timed out, not a Git workspace, changed
submodule, nested repository, special or unreadable file, undecodable name, or
an exhausted budget. Only regular files inside the repository are opened
(`O_NONBLOCK | O_NOFOLLOW`, type checked again on the open file), so a named pipe
cannot block it.

| Budget per fingerprint | Default |
|---|---|
| Bytes read, all files together | 32 MiB |
| Wall time, including Git | 5 s |
| Changed files | 256 |
| Manifest files | 64 |

These are engineering estimates, not measurements. An exhausted budget stops the
scan and yields an incomplete fingerprint. A verification command can therefore be delayed by
up to about 5 s before and 5 s after it, longer when observations queue up.

Freshness is derived when records are shown and never stored:

- **current**: two complete, identical fingerprints;
- **stale**: something is known to have changed;
- **unverifiable**: either side is incomplete (including all records of older
  schemas).

Stale is not failed: the recorded status does not change. Any change anywhere in
the workspace makes a record stale. There is no exception for a narrow scope,
because nothing here can show that a change elsewhere is irrelevant.

The footer is refreshed once per turn after tools that may have changed the
workspace. Edits made outside Pi appear at the next observation;
`/verification-status` always looks again.

## Commands and tool

- `/verification-status`: counts, freshness, storage problems, last settle.
- `/verification-report [N]`: the N newest records (default 10, at most 50).
- `verification_record` tool: lets the model report `blocked`, `skipped`,
  `not_run`, `unknown`, `partial`, `failed` or `interrupted`. `passed` (observed only)
  and `stale` (derived only) are refused. It says explicitly when a record could
  not be saved.

## Storage

`~/.pi/agent/state/verification-evidence/<workspace-key>/` (directories 0700,
files 0600; override the root with `PI_VERIF_EVIDENCE_DIR`).

Each extension instance appends to a segment file that it created exclusively:
`<time>-<pid>-<random>.open.jsonl`, renamed to `.jsonl` when full or when the
session ends. Parent agents, subagents and parallel sessions therefore never
write the same file.

Why not one file with a lock: rotation would have to exclude every append, so
each append needs the lock, and recovering the lock of a crashed writer without
ever stealing a live one is the hard part. With one owner per file there is no
lock, no rotation and no append to lose. The cost is several small files and a
merge when reading.

Retention: creating a segment (100 records or 64 KiB at most) first deletes the
oldest deletable segments so that the store stays within 500 records, 512 KiB
and 100 files. An open segment whose process is alive is never deleted, so many
parallel writers can exceed the limits by one segment each until they finish.
Open segments of ended processes are deletable.

When a record cannot be stored it is kept in memory, the footer shows
`NOT SAVED` with the error code, and one warning is shown.

### Record fields (schema v4)

`v`, `id`, `ts`, `sessionId`, `repo`, `cwd`, `category`, `command`, `scope`, timing,
`exitCode`, `processOutcome`, `checkSemantics`, `interrupted`, `truncated`,
`changedDuring` (`null` = not observable), `fingerprint`, `status`, `source`
(`tool` = reported by the model, the others are observed), `uncertainty`.

New in v4: `fingerprint.complete` and `incompleteReason`; `changedDuring` may be
`null`; `scope` is repository-relative. Removed: `taskName`, `scopeIndependent`,
`fingerprint.dirty`, `dirtyPartial`, `incomplete`.

### Privacy

- `command` is a program and subcommand from a fixed vocabulary, or a script file
  name; everything else is `(other)`. No arguments, assignments or output.
- `scope` only holds arguments that exist as paths inside the repository.
  `scope` describes the command; it does not claim coverage.
- `uncertainty` is a fixed phrase for observed records. For model-reported ones it
  is free text: URLs, credentials, tokens and e-mail addresses are redacted by
  pattern and the length is limited to 200. Patterns cannot catch every secret.
- `repo` and `cwd` are absolute paths and contain the user name. Session names are
  not stored.

## Knobs

- `PI_VERIF_EVIDENCE=0`: disable the extension.
- `PI_VERIF_EVIDENCE_DIR=/path`: relocate the state directory.

## Activation

**Disabled since 2026-12-17** by `"-extensions/verification-evidence/index.ts"` under `extensions` in
`~/.pi/agent/settings.json`; remove that entry to enable it. Before its first activation:
`tsc --noEmit` clean, 90 logic tests passing, and a stub-server run in Pi 1.10.0
(recorded a passing `node --test`, then announced it stale on the next write).

Disable: `PI_VERIF_EVIDENCE=0`, or move the directory back to
`extensions-staging/`. Records can be deleted separately.

## What the model sees

One line appended to the first successful `edit`/`write` result after a passing
record: the earlier pass is stale. Changes made through `bash` do not trigger
the line; the footer and `/verification-status` still show them as stale.

## Checks

```sh
cd ~/.pi/agent/extensions-staging/verification-evidence
tsc --noEmit -p tsconfig.json     # paths point at the installed Pi release
node --test tests/logic.test.ts   # 90 tests
```

`index.ts` (event wiring, storage reporting, commands) has no automated test,
because it needs Pi modules; only the paths named above were exercised.

## Known limitations

- Not visible: ignored files other than the listed manifests, files marked
  `assume-unchanged` or `skip-worktree`, the toolchain, installed dependencies,
  environment variables, services, and an edit that is undone before the
  command ends.
- A check whose configuration weakens enforcement (an ESLint rule set to
  `warn`, `testFailureIgnore`, a runner plugin) still exits 0.
- Test evidence is read from the output with patterns; a program can print
  misleading text. Quiet modes without a summary give `partial`.
- `npm test`, `make test` and `cd dir && go test` can reach `partial` at most.
- A check that writes non-ignored files into the repository changes the
  workspace and gives `partial`.
- Submodules with changes and repositories with more than 256 changed files are
  never `current`.
- A hung network filesystem can still block the synchronous path checks of
  `scope` and of the store.
- Process ids decide whether a writer is alive, so a state directory shared
  between machines or PID namespaces is not supported.
- Storage failure, abort-in-flight and retention were not exercised inside Pi.

## Future enforcement (not implemented)

`agent_before_settle` could append one reminder when evidence for a completion
claim is missing, failed or stale.
