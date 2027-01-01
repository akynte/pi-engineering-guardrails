---
description: Plan a change without implementing it - risk class, investigation, implementation and verification plan
argument-hint: "<what to change>"
---
Plan this task: $ARGUMENTS

This command only plans. Do not edit, create or delete files, do not run tests, builds, installers or migrations, and do not change Git state, services or configuration. Reading files and read-only inspection commands are fine. The plan is the result: deliver it in the reply, then stop. Running this command does not authorize the implementation, whatever the risk tier; that needs a separate request from the user.

Produce:

1. **Risk classification**: the tier from the global AGENTS.md (Change Risk and Workflow) and the reason.
2. **Required investigation**: what you read and what it established, with file references, and what still has to be investigated before implementing. Label statements confirmed, observed or assumed; code and tests show behavior, not what the user wants. For new behavior, include the table of `~/.pi/agent/skills/critical-change/references/decision-sweep.md`.
3. **Implementation plan**: expected behavior, the files and interfaces to change, the order of the steps, and how to roll back.
4. **Verification plan**: the checks that would show the change is correct, and which of them need services, side effects or approval. List them as not run.
5. **Open decisions**: those the user has to make, most blocking first. For each, give the options, their consequences and your recommendation. Do not plan on an assumed answer: show where the plan differs by option.
6. **Approval requirements**: what the user must approve before or during implementation under the global AGENTS.md (irreversible steps, production state, dependencies, Git operations), or "none beyond the request to implement".

Scale the depth to the tier. Trivial or ordinary: a few lines per section. Significant or critical: load the critical-change skill and cover its sections 1 to 7 (requirements and acceptance criteria, existing implementation, invariants, change impact, failure modes, data integrity, verification plan) as analysis only; the limits above take precedence over any step in that skill that edits files or runs checks.
