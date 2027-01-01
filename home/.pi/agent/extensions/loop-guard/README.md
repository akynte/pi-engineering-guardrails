# loop-guard

Stops unproductive repetition and recovers from it a bounded number of times.
Never edits, resets or deletes workspace files; never touches the model server.

| Signal | Mechanism | Default | Rationale (measured on this machine) |
|---|---|---|---|
| Repeating reasoning/reply | abort mid-stream | ≥85 % duplicate segments over 8,000 chars | 41 of 7,327 recorded thinking blocks trip, 0 of 1,724 text blocks |
| Repeating tool arguments | abort mid-stream | ≥95 % over 24,000 chars | 0 of 8,229 recorded tool calls trip |
| Same call, same result | note / block / stop | 3 / 5 / 8 (×3 for sleep, wait, watch, tail, until) | legitimate maximum seen: 3 |
| Failed call resent unchanged | block | edit: 2nd try; other tools: 4th | an edit failure is deterministic, a test may be flaky |
| Same command failure across edits | note / stop | 3 / 8 | |
| Consecutive force-closed thinking | note / stop | 3 / 6 | observed runs of 9 and 10 |
| Output tokens per user message | checkpoint / wind down | 150k / 400k | tightened 2026-12-17; legitimate work once reached ~690k, so a stop may just need a "continue" |
| Budget nearly used | the model is told once, with the amounts | 85 % of tokens or turns | added 2026-12-31: in all 4 private-project wind-downs tools were blocked mid-step, leaving work uncommitted or the report unwritten |
| Turns per user message | wind down | 1,000 | legitimate work reached 665 |
| One generation | abort | 45 min | 32k tokens takes under 15 min at normal speed |
| Automatic recoveries per user message | then clean stop | 2, restored after 25 clean turns | |
| Second interruption soon after a recovery | stop and ask | within 10 min (`recoveryWindowMinutes`, 0 disables) | a recovery that did not help |
| Ignoring the wind-down | stop | 50k more tokens or 10 turns | |

A recovery runs at `recoveryEffort` (`low`; set `""` to keep your level). Budget
stops never retry. Counters reset on each message from you; compaction forgets
successful calls. An answered `ask_user_question` counts as a message from you
(a cancelled one does not), and that tool is never blocked or aborted. At a budget
limit the other tools are blocked so the model can report and stop.

Settings: `config.json`. Disable: `PI_LOOP_GUARD=0`. Events (counts only):
`~/strata-an/loop-guard-events.jsonl`. Tests: `node --test tests/*.test.ts`.

## Limits

- Paraphrased loops (new wording, same idea) are only caught by the tool,
  force-closed and budget rules.
- A stop raised by a tool rule aborts the run, including sibling tools still running.
- The force-closed rule depends on Strata's wrap-up sentence.
- Thresholds were calibrated on recorded text; recovery quality with the real
  model has not been measured.
