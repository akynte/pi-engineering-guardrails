---
description: Write a clean handoff for a fresh session after repeated failed attempts
argument-hint: "[extra focus]"
---
Stop working on the problem. Write a handoff for a fresh session; do not attempt further fixes. $ARGUMENTS

Use these headings, briefly, with evidence (file:line, command and result):

1. Original objective (the user's words).
2. User restrictions and approvals (word for word).
3. Acceptance criteria, each: met / not met / not verified.
4. Current changes: files modified and untracked, what each change does. Check with git status, do not rely on memory.
5. Confirmed evidence.
6. Failed approaches and the observed reason each failed.
7. Remaining issues and the unverified assumptions.

Mark sections 1 to 3 "instructions" and sections 4 to 7 "historical notes, to be re-checked against the source". Do not include reasoning traces or transcript excerpts.

If the user's restrictions allow file changes, put it in .pi/ledger/TASK.md (keep it under 8,000 characters, move older entries to .pi/ledger/archive/); otherwise only reply with it. Then tell the user to run /new.
