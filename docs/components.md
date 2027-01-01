# Component coverage

This page records how the reviewed source capabilities map to the public package. Private inventory details, machine paths, project data, and historical results are intentionally omitted.

| Area | Public component | Status and boundary |
| --- | --- | --- |
| Decision lifecycle and `/decisions` | `extensions/decision-latch` and `extensions/ask-user-question` | Included. Session-derived deterministic state; interactive question UI is implemented but its interaction was not exercised in the headless smoke test. Subagent detection depends on an optional integration marker. |
| Requirement discovery and change analysis | `skills/critical-change` and `skills/critical-change/references/decision-sweep.md` | Included as model guidance. Not deterministic enforcement. |
| Session ledger, compaction recovery, and bounded continuity | `extensions/project-ledger`, `extensions/compaction-guard`, `extensions/loop-guard` | Included. Loop controls are opt-in. Model and provider behavior remains outside the code guard. |
| Output limits | `extensions/output-cap` | Included, disabled unless explicitly configured. Provider-specific semantics are unverified. |
| Verification evidence | `extensions/verification-evidence` | Included. Records observed results for supported tools; does not establish that checks are sufficient. |
| Static reviewer restrictions | `extensions/static-review-guard` | Included. Only applies when the optional subagent tool calls the named user role. It cannot establish that a reviewer completed its task. |
| Hidden pipeline failures | `integrations/bash/pi-pipe-status.bash` | Included as an opt-in Bash `BASH_ENV` hook. It detects a limited set of pipeline failures and writes diagnostics to stderr; it does not change pipeline status. |

## Excluded from this package

- The shell supervisor and `pi-bash-capped` wrapper are Linux/systemd-specific and depend on a separate process runner whose source identifies it as an unapproved prototype. They are not suitable as a portable core dependency. The package includes only the separable Bash pipeline-status hook.
- The project-config trust guard is tied to a specific third-party package configuration file and lifecycle. It is not a general Pi trust control and is not redistributed. Use Pi's project trust mechanisms and review third-party integrations separately.
- The full multi-stage security-audit framework includes extensive domain-specific audit protocols and tooling beyond the focused change-review integration required here. The public critical-change skill preserves focused security-review separation and the JSON contract in `schemas/security-review-result.schema.json`; the full audit framework is not included.
- Serena, MCP, language-specific environments, and subagent orchestration are not bundled. They remain optional integrations; this package does not redistribute their implementations.
- Private benchmark records, transcripts, project ledgers, model-provider setup, environment-specific defaults, and machine-local manifests are excluded.
