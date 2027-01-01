# Left out, and changed

## Left out

- Credentials, trust decisions, sessions, ledgers, checkpoints, logs, caches, backups and paired-device data.
- The recovery manifest, which describes one machine. `pi-safe-update baseline` writes a new one.
- The inference server, model files and their launch scripts.
- Pi itself and third-party packages, which are installed from their sources at the versions used.
- Historical build notes, benchmark runs and sealed evaluation tasks from the environment's development.

## Changed from the live files

- Home directory paths are `@HOME@`, Node paths `@NODE@`/`@NPX@`, and the relay address and search secret are placeholders. `install.mjs` fills them in.
- API keys are removed or replaced by `local`.
- Serena's project list and `auth_secret` are removed.
- A private project's name in code comments and test comments is replaced.

## Known issues

- `latest-stable-version` can fail to find npm's bundled `semver` with some Node installs (seen with Node 26 from mise). Two of its private-registry tests then fail and it reports no version.
- One `security-audit` test needs the skill to be inside a git repository, so it fails when run in an installed copy.
- `verification-evidence` is disabled in the shipped settings.
