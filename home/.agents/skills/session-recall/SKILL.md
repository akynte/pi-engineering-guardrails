---
name: session-recall
description: Recover prior context for this project — search past Pi session transcripts, compaction checkpoints, the task ledger, Serena memories and ADRs. Use when resuming work, when asked "what did we decide", or after compaction when the summary is insufficient.
disable-model-invocation: true
---

# Session recall

Sources, in order of authority:
1. `.pi/ledger/TASK.md` — notes on the latest recorded task (model-maintained claims; may be a different task). Older ones: `.pi/ledger/archive/`.
2. `.pi/ledger/checkpoints/*.md` — every compaction summary with modified/read file lists.
3. Serena memories: `list_memories` then `read_memory` (project facts in `.serena/memories/`).
4. `docs/adr/*.md` — architectural decisions.
5. `git log --oneline -20`, `git status` — what actually happened to the code.
6. Past transcripts: `pi-recall "<regex>"` (script in ~/.local/bin) searches this project's session JSONL files under `~/.pi/agent/sessions/` and prints matching user/assistant text with session file and date. Example: `pi-recall "Kafka|UserLoggedIn" | head -50`. Resume an old session with `pi -r` (picker) or `pi --session <file>`.

Report what you recovered and what you could not confirm. Summaries and memories are lossy; prefer repository evidence.
