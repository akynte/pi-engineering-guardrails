# Pi safe update, baseline and recovery

`pi-safe-update` (`~/.local/bin/pi-safe-update`, Node, no daemon) validates a Pi release in isolation
before it becomes active, and undoes an activation. It uses Pi's own managed layout
(`~/.pi/agent/install/releases/<version>`, `install/current-version`) and writes nothing else to the
live installation: **settings, credentials, sessions, trust and repositories are never touched by
`test`, `apply` or `rollback`.**

## Daily commands

```
pi-safe-update status              # active release, pins, interrupted update, drift, backup age
pi-safe-update check               # newest stable release vs installed (network: release metadata only)
pi-safe-update test 1.11.0         # prepare in isolation, show notes, run the compatibility suite (~1 min)
pi-safe-update apply 1.11.0        # switch install/current-version (atomic); refuses unless validated
pi-safe-update rollback            # runtime back to the previous release
pi-safe-update diff                # configuration changes since the last baseline tag
pi-safe-update baseline -m "why"   # commit allowlisted config, tag, pin runtime, private backup (verified)
```

## Check for updates
`pi-safe-update check` asks `pi.dev/api/latest-version`. Prereleases are ignored (`--prerelease` to
consider them). Pi's own start-up notice and `pi update` are not replaced.

## Validate a candidate
`pi-safe-update test <version>`:
1. Takes a lock, checks prerequisites (Node ≥ 22.19, npm, curl, 3 GiB free, no native update running,
   no interrupted activation). Anything missing stops the command.
2. Prepares `install/candidates/<version>` the way Pi's updater does (`package.json` and
   `package-lock.json` from the installer API, `npm ci --ignore-scripts`), starts it with `--version`.
   `releases/` and `current-version` are not touched. `--source <dir>` uses a prepared tree instead.
3. Prints the candidate's own changelog from the active version to the candidate: all *Breaking
   Changes*, plus entries mentioning things this setup relies on (extension events, compaction, trust,
   settings, MCP, subagents, models). The keyword filter is a pointer, not an analysis: read the notes.
4. Runs `~/.pi/agent/compat/run.mjs` against the candidate in a disposable HOME that holds copies of the
   configuration and wrappers, a stub model server and fake MCP servers. No credentials, sessions,
   trust decisions or repositories are copied; every wrapper, child process and subagent resolves to the
   candidate. Mandatory checks must all pass; an unavailable prerequisite counts as not passed.
5. Verifies that the latest private backup (an encrypted one is decrypted with gpg in batch mode, so the key must be available in gpg-agent; a passphrase-only archive cannot be checked this way and the check fails and says why - run `verify-backup` in a terminal instead; edits to tracked files since the baseline are reported as a note, not a failure) restores into a temp directory and matches the Git baseline
   (mandatory), that the live settings/credentials/models/trust/AGENTS.md did not change meanwhile and that
   the candidate tree did not change. Result and tree digest are recorded in `safe-update/tests/<v>.json`.

Compatibility suite (`node ~/.pi/agent/compat/run.mjs --release-dir <dir> --version <v>`):
mandatory: executable resolution, startup and model/thinking/output-cap/sampling surface, AGENTS.md /
skills / prompts / disabled extensions, roles and subagent limits (and the child's Pi version),
compaction-guard / ledger / loop-guard / trust-guard unit tests (these exercise the extension logic only, not the candidate; the behavioral checks next to them do), compaction hook and ledger recovery, the 255360-token (400000 reserve; PolyStrata cannot take a prompt above ~325K on 8 GiB) automatic
compaction threshold, loop guard (blocking, bounded recovery, interrupting a repeating stream), Serena
trust handling and the untrusted-repository start-up guard, pi-static / pi-restricted tool lists, shell
wrapper, sandbox isolation and fail-closed behaviour. Optional: package versions match the lock file,
web/todo tools. `--selftest` runs each check against a deliberately broken fixture (loop guard off,
compaction hook missing, widened tool lists, trust guard missing, wrong executable, credentials mounted
into the sandbox) and fails if the check does not notice. Manual (never reported as passed): interactive
TUI, the real model's behaviour, real Serena/Playwright, a real data migration, sandbox with a real project.

## Activate a validated version
`pi-safe-update apply <version>` refuses unless the validation is present, was made against the
currently active release, the configuration digest is unchanged and the prepared tree still has the
tested digest. Then: pin the active release in `install/known-good/<v>` (an independent copy plus a tree digest that is checked before a restore), move the tree to
`releases/<v>`, replace `current-version` by atomic rename, start Pi through the real launcher and check
its version; if that fails the pointer is restored. Running Pi sessions are not touched. A downgrade
needs `--allow-downgrade`. Afterwards use Pi for a while, then `pi-safe-update baseline` to record the
new state as known-good.

### Accepted warning and the patched package
`startup-surface` accepts one known warning, from remote-pi 0.7.0 only: it lists Pi's own packages as
dependencies instead of peer dependencies. `settings.json` pins `npm:remote-pi@0.7.0`, because
`patches/remote-pi-new-session.mjs` changes the installed file and any reinstall drops that change. To
upgrade: raise the pin, install, check whether "/new" from the phone works; adapt the patch if not.

## Roll back
- Runtime: `pi-safe-update rollback [--to <v>]`. Works without a running Pi; restores the release from
  `known-good` if `releases/` lost it. Only `current-version` changes.
- Interrupted activation (crash, power loss): `pi-safe-update status` says so; `pi-safe-update recover`
  completes it if the new release starts, otherwise reverts.
- Configuration is a separate decision: `pi-safe-update diff`, then `pi-config checkout <baseline-tag> -- <path>`
  for tracked files, `pi-safe-update restore-config <archive> [--apply]` for private files (dry run by default;
  never deletes; skips files newer than the backup unless `--overwrite-newer`; copies overwritten files to
  `safe-update/overwritten-<ts>/`). Sessions are never part of either.

### Emergency recovery (Pi, or `pi-safe-update`, will not start)
Needs only a shell:
```
I=~/.pi/agent/install
ls "$I/releases" "$I/known-good"                       # what exists
printf '%s\n' 1.10.0 > "$I/current-version.tmp" && mv "$I/current-version.tmp" "$I/current-version"
if ! [ -x "$I/releases/1.10.0/node_modules/.bin/pi" ]; then
  [ -e "$I/releases/1.10.0" ] && mv "$I/releases/1.10.0" "$I/releases/1.10.0.damaged"
  cp -a "$I/known-good/1.10.0" "$I/releases/1.10.0"
fi
~/.pi/agent/bin/pi --version
```
If an extension is the problem: `pi --no-extensions`, or `pi-config checkout <baseline-tag> -- .pi/agent/extensions/<name>`.
If Node is the problem: install Node ≥ 22.19 (fnm), the launcher needs nothing else.
Rollback to a release that was never pinned and was pruned by `pi update` is impossible; reinstall it with
`pi-safe-update test <v> && pi-safe-update apply <v> --allow-downgrade` (lock-pinned, needs network).

## Inspect configuration changes
`pi-safe-update diff` (tracked changes since the last `baseline-*` tag, plus files the allowlist does not track),
`pi-config log`, `pi-config diff <tag>`. `pi-safe-update status` also lists dependency drift against the manifest.

## Create a new known-good baseline
`pi-safe-update baseline -m "message"`: audits tracked files (sensitive names, gitleaks if installed, no remote),
refuses if intentional new files are not tracked (add with `pi-config add -f <path>`), regenerates
`recovery/MANIFEST.json`, commits tracked changes, tags `baseline-YYYYMMDD-HHMMSS`, pins the active release,
writes a private backup and verifies it by restoring into a temp directory. Nothing is pushed.

## Restore after an operating-system reinstall
1. Install Node ≥ 22.19 and Pi (`curl -fsSL https://pi.dev/install.sh | sh`), plus `git`, `bubblewrap`, `systemd`, `uv`.
2. Copy the newest `pi-private-*.tar.gz` (and your `~/.pi-private-backup` copy) back; unpack to a temp dir `T`
   (`gpg -d … | tar -xz` if encrypted).
3. Repository and tracked files (rehearsed on an empty home: 125 files identical, `status` clean):
   ```
   git clone --mirror T/config.git.bundle ~/.pi/config.git
   git --git-dir ~/.pi/config.git config core.bare false
   echo '*' > ~/.pi/config.git/info/exclude            # the allowlist: everything not added with -f is ignored
   git --git-dir ~/.pi/config.git --work-tree ~ checkout -f main
   git --git-dir ~/.pi/config.git remote remove origin   # the baseline audit refuses a repository with a remote
   ```
   `T/PRIVATE-MANIFEST.json` names the baseline tag and HEAD commit the archive was made at.
4. Private files: `pi-safe-update restore-config <archive> --apply` (modes preserved).
5. Packages at the versions in `~/.pi/agent/recovery/MANIFEST.json`: run `pi` once (it installs `settings.json` packages),
   check `pi-safe-update status` for drift; `uv tool install serena-agent==…`.
6. Match the recorded Pi version if it differs: `pi-safe-update test <v>` then `apply <v> --allow-downgrade`.
   Then run `pi-safe-update test <active version>` to confirm the restored setup.

## What is in Git, what is not
Repository `~/.pi/config.git` (work tree `$HOME`, no remote, `info/exclude` is `*`): only files added with
`pi-config add -f`: AGENTS.md, settings.json, mcp.json, agents, prompts, skills, extensions (with tests), `compat/`,
`docs/`, `recovery/MANIFEST.json`, selected `~/.agents/skills`, `~/.local/bin/pi-*` and `serena-langsync`.
The audit behind `baseline` fails closed: a missing or failing gitleaks, a sensitive file name, credentials embedded in a URL, a
remote on the repository, or a finding in any tracked file (including the generated manifest) blocks the baseline; only the known fixture directories (verification-evidence and compaction-guard tests, whose "secrets" are fake redaction inputs, and the project-onboarding fixtures) are exempt. Remote URLs in the manifest have credentials stripped.
The audit scans what would be committed. For a file marked skip-worktree (`pi-essentials.json`, whose local copy holds the
Brave key) that is the version in the index, so the local key does not block a baseline, and is in neither Git nor the backup.
**Not in Git:** `models.json` (holds a provider key), `auth.json`, `trust.json`, `models-store.json`, `sessions/`, `backups/`,
`install/` (runtime, rebuilt from release lock files), `npm/node_modules`, `git/` packages (pinned by commit in the manifest),
`safe-update/` state, project ledgers, caches, `*.bak*` files.

## Private backup (outside Git)
`~/.pi-private-backup/pi-private-<ts>.tar.gz` (directory 0700, file 0600): `auth.json`, `models.json`, `trust.json`,
`mcp.json`, `~/.serena/serena_config.yml`, a Git bundle of `config.git`, manifests with checksums and modes. Created by
`pi-safe-update backup` (and `baseline`), verified by unpacking, re-cloning the bundle and comparing checksums.
**It is not encrypted by default** (no GPG key exists here; Pi does not provide one): it relies on file permissions on the same
disk, which does not survive disk loss. For encryption use GnuPG, not a home-made scheme:
`pi-safe-update backup --gpg-recipient <key-id>` or `--gpg-symmetric` (asks for a passphrase), then copy the file off the machine.

## Dependencies that need separate maintenance
Node.js (fnm; Pi needs ≥ 22.19) · npm packages `@rahularya01/pi-essentials`, `pi-token-usage` (`~/.pi/agent/npm`, versions
in the manifest; `static-review-guard` imports a private file of pi-essentials, so the compatibility suite must be re-run
after updating it) · the superpowers Git package (commit pinned in the manifest) · uv tools `serena-agent`, `pyright` ·
Playwright MCP (`@playwright/mcp` pinned in `mcp.json`, fetched by npx) · `bubblewrap`, systemd user session, `gitleaks` ·
PolyStrata and models (not managed here).

## Operations that bypass the protection
`pi update` / `pi update --self|--extensions|--all`, `pi install`, re-running the installer, `npm i -g`, editing
`install/current-version` by hand, restoring old files over `~/.pi/agent`, `git` commands on `config.git` other than
through `pi-safe-update baseline`, extension-triggered installs (serena-langsync language servers), and any change made
after `test` (the configuration digest makes `apply` refuse, but a native update does not ask). `pi update` also prunes
`install/releases` down to the active and running releases: that is why `baseline` and `apply` pin the known-good release in
`install/known-good/`. Pi's own update notice is unchanged.

## Known limits of the tooling
- `apply`/`rollback` take their own lock and check Pi's `install/update.lock` only at start; a native `pi update` started in the middle
  of an activation is not blocked. Do not run both.
- Pi renames its process to `pi`; `status` finds running sessions through `/proc` and the launcher's environment, which could miss one.
- `.damaged-<timestamp>` directories (a release replaced from its pin) and `install/candidates` leftovers are never deleted automatically.
- An interrupted `backup` leaves temporary directories until the next `backup`, `baseline` or `verify-backup`, which sweep them.
- The configuration digest covers the config, external skills, launcher, wrappers, npm package versions and git package commits; it does not
  cover `models.json` contents beyond what the suite copies (endpoints are replaced by the stub) or anything under `node_modules`.
- `~/.pi/agent/models.json` (holds a provider key) and `trust.json` are mode 0664, and about 17 older `models.json.bak-*` copies are 0664 too.
  `chmod 600` them yourself; the tooling does not change live permissions.

- Two processes starting within microseconds can race on the lock directory; a reverted `apply` leaves its `releases/<v>` in place (a native `pi update <v>` would activate it unvalidated).

## Not covered
No release other than 1.10.0 (and the older 1.9.1, tested in isolation only) has been run through this suite. A candidate that
changes the session file format, settings migrations on real data, TUI behaviour, or the real model's response to a changed
prompt can pass every check here. Read the release notes and keep the previous release pinned until you are satisfied.
