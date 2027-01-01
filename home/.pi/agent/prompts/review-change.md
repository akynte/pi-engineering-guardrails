---
description: Independent review of the current change by the reviewer subagent
argument-hint: "[base-ref] [extra focus]"
---
Arrange an independent review of the change since ${1:-the merge-base with the default branch}.

The user's restrictions override the steps below. If delegation is prohibited or there is no subagent tool, review the change yourself and say it was not independent. If execution is prohibited, run none of the commands below: report them as not run, and use the static-reviewer subagent with the diff and baseline evidence you were given or can read from files.

1. Collect facts, not conclusions:
   - the original request and requirement sources, quoted or linked;
   - the acceptance criteria and confirmed invariants (the traceability table if one exists);
   - the base commit, the exact `git diff` command and `git diff --stat`, and the untracked files: `git diff` does not show them, so the reviewer must read them directly;
   - the quality-gate inventory for the change. Replace `<base>` (the requested base ref as given, otherwise the merge-base commit) and `<tier>`, and run it as one command:

     ```sh
     ( files=$(mktemp) && trap 'rm -f -- "$files"' EXIT &&
       root=$(git rev-parse --show-toplevel) && base=$(git rev-parse --verify "<base>^{commit}") &&
       { git -C "$root" diff --name-only --no-renames -z "$base" -- &&
         git -C "$root" diff --cached --name-only --no-renames -z "$base" -- &&
         git -C "$root" ls-files --others --exclude-standard -z; } > "$files" &&
       python3 -I ~/.pi/agent/skills/project-onboarding/scripts/quality_gates.py --repo "$root" --changed-files-from0 "$files" --risk <tier> --json --no-limit )
     ```

     This covers committed, staged, unstaged and untracked changes since the base; a rename counts as its old and its new path. Do not pass paths through `$(...)`: names with spaces break. The subshell removes its own temporary file on success and on failure, and a failed step gives a non-zero exit. Without an inventory, fix the base instead of treating the change as empty. If Pi reports the output as truncated, read the rest from the full-output file it names. Report `discovery.gaps` and an empty change set as they are;
   - the verification actually performed: each command with its exit status, and the checks not run with the reason.
   Leave out your own assessment of correctness and your summary of what the change does.
2. Delegate to the reviewer subagent (static-reviewer for a static review) with that material and this brief: "Form your own reading of the requirements from the sources; do not adopt the implementer's interpretation. Check the diff against every acceptance criterion and invariant. Look for regressions, broken API/event/schema/serialization contracts, unhandled error and failure paths (timeouts, retries, duplicates, partial failure, concurrency), data-integrity and migration risks, tests that would still pass without the change or were weakened, missing edge cases, and unnecessary complexity. Compare the relevant and required quality gates with the verification evidence: name every completion claim the evidence does not support and every required gate not run. If you have bash, it is not mechanically read-only: do not modify project files, the git state or any service, and run only read-only commands and the checks or isolated temporary verification this task explicitly permits. Report findings first with file:line, severity (critical / important / minor) and evidence, then the unsupported claims, then what you could not check. ${@:2}"
For static-reviewer, put the diff itself or a path to it in the task, because it cannot run git.
3. The reviewer runs on the same model: verify every finding yourself before acting on it; its agreement is not proof.
4. Correct, reverify and limit further rounds as in Independent Review (global AGENTS.md); if this command only asked for a review, report without changing code. Report the findings, what you changed in response, and what remains unverified.
