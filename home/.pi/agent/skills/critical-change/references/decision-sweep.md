# Decision sweep

Finds decisions that a request leaves open. Do it before writing code for any new feature or behavior.
If the request adds no new resource, action or rule (a rename, a typo), stop here: there is nothing to sweep.

1. **Restate** in a few lines: who acts, on what, and what must never happen.
2. **Find the facts** in code, schema, configuration and documents. Note file and line. Never ask the user
   for something you can look up.
3. **Sweep** every new resource and action with these questions:
   - Scarcity: what is limited, shared or unique? Is there more than one limit?
   - Authority: who may see, create, change or cancel it? Across customers or tenants?
     Could an outsider forge, repeat or guess it?
   - Change over time: which states exist, which steps are forbidden, can they be undone?
   - Twice, together, halfway: what if it is repeated, runs at the same time, or stops midway?
   - Exactness: money, quantities, rounding, time zones, first and last allowed value.
   - Existing data and users: what is stored already, and who relies on it?
   - Failure and evidence: what if a dependency fails or is slow, and who would notice?
   - Limits: which time, size or volume limits are stated, and what could break them?
4. **Classify** each finding in a short table:
   - derived: cite the request, the user's answer or a document the user approved;
   - technical default: on the list below;
   - needs the user's decision;
   - not applicable: say why.
   What code or tests do today shows behavior, not that the user wants it.
   Irreversible, destructive or permanent effects are derived only if the user stated them: when
   they happen, what is deleted or kept, and whether there is a way back. Otherwise ask.
5. **Ask** what needs a decision with ask_user_question. Start with questions that block others, and leave
   out those that depend on an open answer. Each option says what it means for users; mark the one you
   recommend. Never offer "explain first" or "not sure" as an option: picking it would count as a decision.
6. **Repeat** after each answer and when new evidence appears, until nothing needs a decision.
7. **Check**: every derived rule and every decision gets a test or another check.

## Technical defaults

Choose these yourself when the project has no rule and the choice is easy to change later. Name each one in
the final report. Approved by the user on 31 December 2026; anything else is the user's decision.
A default never settles what is deleted, kept, sent, charged, shown or allowed.

1. Timeouts, retry counts and waiting times, for calls that are safe to repeat.
2. Batch sizes, page sizes and limits on parallel work inside the program.
3. Names, file layout and code structure, following the project.
4. Data structures, algorithms, and the way of locking or using transactions, as long as every confirmed
   rule holds.
5. Internal error types, and the wording and level of log messages, without personal data.
6. The format of new internal ids, and storing times in UTC.
7. The kind, names and data of tests.
