# Configuration

The package does not write into Pi settings during installation. Extensions that keep state use documented environment overrides or the Pi state directory.

| Variable | Default | Effect |
| --- | --- | --- |
| `PI_LOOP_GUARD` | unset (disabled) | Set to `1` to enable repetition and work-budget controls. Optional JSON overrides: `PI_LOOP_GUARD_CONFIG`; count-only local audit: `PI_LOOP_GUARD_LOG`. |
| `PI_AGENT_MAX_OUTPUT_TOKENS` | `0` (disabled) | Positive integer enables a request output cap. Optional effort floors: `PI_AGENT_MAX_OUTPUT_TOKENS_HIGH`, `PI_AGENT_MAX_OUTPUT_TOKENS_XHIGH` (unset floors add no provider-specific values). |
| `PI_COMPACTION_GUARD` | enabled | Set to `0` to disable the compaction preflight. Tuning: `PI_COMPACTION_RETRY_BUDGET`, `PI_COMPACTION_SUMMARY_CHARS`, `PI_COMPACTION_THINKING_TOKENS`; audit path: `PI_COMPACTION_AUDIT`. |
| `PI_VERIF_EVIDENCE` | enabled | Set to `0` to disable verification evidence. Storage path: `PI_VERIF_EVIDENCE_DIR`. |
| `PI_ALLOW_CHANGES` | unset | Set to `1` only when you deliberately authorize non-interactive runs to make changes. A TUI session is unaffected. |

Some boundaries use optional integration conventions: subagent detection recognizes `PI_ESSENTIALS_SUBAGENT`, and process visibility recognizes markers set by a shell-supervision integration. Without those integrations, subagent isolation and running-process visibility are limited. These values are not permissions or user confirmation.

Avoid copying example values into business or authorization policy without an explicit decision. Numerical guard thresholds are engineering defaults and should be configured for the user's own workload.
