---
name: critical-change
description: Analysis for significant and critical changes — business-critical or financial logic, persisted data and migrations, concurrency, multi-tenant data, public APIs/events/schemas, cross-module or architectural changes. Covers requirements and acceptance criteria, domain invariants, change impact, failure modes, data integrity, verification plan, independent review and production readiness. Use before implementing such a change and again before declaring it complete.
---

# Critical change analysis

Use for the significant and critical tiers defined in the global AGENTS.md
(Change Risk and Workflow). Not for trivial edits.

Do the analysis before editing code, one short section per heading, and write
it down once: criteria, invariants and the traceability table (section 7) in the
project ledger when there is one, with only a summary and open points in your
reply; otherwise in the reply. Leave out sections that do not apply.

Label every statement by its source:

- **Confirmed**: stated by the user or a document the user approved. Cite it.
- **Observed**: what the current code does or a test asserts. It is not a
  requirement until confirmed; it may be the bug. Keep such tests passing,
  but do not extend their rule.
- **Assumed**: neither. Ask when an assumption changes the outcome; never
  turn an assumption into a business rule.

## 1. Requirements and acceptance criteria

- Expected behavior in one paragraph.
- Acceptance criteria as checkable statements (given / when / then, or
  input → output), including error and boundary cases.
- Only the non-functional requirements that apply: latency, throughput,
  consistency, availability, compatibility, security, retention, audit.
  Every limit stated in the request, a document or a contract (time, size,
  rate) is a criterion. Never invent a target: without one, name the risk.
- Scope: what is in, what is explicitly out.
- Decisions the request leaves open: `references/decision-sweep.md`. Do not
  repeat a sweep already done for this task.

## 2. Existing implementation

- Entry points and the execution path from input to persisted effect
  (Serena `find_symbol`, `find_referencing_symbols`; grep elsewhere).
- Existing helpers, abstractions and patterns to reuse; the project
  AGENTS.md, ADRs, glossary and tests that describe this area.

## 3. Domain invariants

Table: invariant | source label | where enforced (code, DB constraint,
test, nowhere) | effect of this change.

Check the ones that apply:

- Ownership and authorization: who may read or change what.
- Entry points and outside input: who could forge, replay, guess, flood or
  oversize it, and which control stops that.
- Tenant isolation: every query, cache key, queue, file path and log line
  scoped to the tenant.
- State machines: allowed and forbidden transitions, terminal states,
  who may trigger each.
- Money: integer minor units or a decimal type, never binary floating
  point; currency carried with the amount; rounding mode and the step
  where it happens; totals conserved across splits, fees and refunds.
- Time: stored in UTC, time zone and DST handling, inclusive or exclusive
  boundaries, clock source, monotonic clock for durations and timeouts.
- Uniqueness, idempotency keys, ordering guarantees, and what must happen
  atomically.

## 4. Change impact

List each dependent with evidence and confidence (confirmed by a tool or
compiler, or uncertain: reflection, string-built names, configuration):

- Direct and indirect callers; implementations of changed interfaces.
- Consumers in other modules, languages and repositories.
- API, event, message and serialization contracts; generated clients and
  their generator inputs; schema registries.
- Database schema, queries, indexes, constraints and data in flight.
- Configuration, environment variables, feature flags, deployment
  manifests, CI jobs, documentation, tests.

For Go, Kafka, HTTP/gRPC and TypeScript command recipes, load
`impact-analysis`.

## 5. Failure modes

For each external call and each state change, decide the intended
behavior when it: fails, times out, partially succeeds, is retried, runs
twice, arrives out of order, runs concurrently with itself, receives
invalid / empty / oversized input, meets a slow dependency, is killed
midway, or runs next to the previous version during a rollout.

Defaults unless the project says otherwise:

- A timeout on every remote call; cancellation propagated.
- Retry only idempotent operations, or use idempotency keys; bounded
  retries with backoff and jitter.
- Bounded concurrency, queues and batch sizes; backpressure instead of
  unbounded buffering.
- Resources released on every path; graceful shutdown drains work.
- Errors carry context and are surfaced, never swallowed to look
  successful.
- Slow work never runs while a lock, a transaction or a caller with a time
  limit waits for it.
- Two effects that belong together (a saved state and a message, a row and a
  file): say what completes the second after a crash, and who notices if not.

### Try to break the design

Before implementing, attack the chosen design: write at least one concrete
counterexample attempt per important invariant (an input, event ordering,
interruption, partial failure, inconsistent stored state, exhausted
resource or restart) and say why the design survives it or how it changes.
For a consequential design name one simpler alternative and why it lost.
A design that needs another flag or special case after each counterexample
is the wrong design: go back.

## 6. Data integrity and migrations

For schema changes and backfills read `references/database-migrations.md`.


- Transaction boundaries: what must be atomic. No remote calls inside a
  database transaction unless designed for it.
- Concurrent updates: name the anomaly (lost update, write skew, phantom)
  and the guard (row lock, optimistic version, constraint, serializable
  isolation).
- Constraints as the last line of defense: unique, foreign key, check,
  not null.
- Database write plus message: outbox or an equivalent; consumers
  idempotent.
- Migrations: expand → migrate → contract; compatible with the version
  still running; safe online (locks, large tables, batched backfills);
  reversible, or a documented roll-forward; recovery from a half-applied
  migration.

## 7. Verification plan

Map every acceptance criterion and invariant to evidence. Choose test
types by risk, not by habit or coverage targets:

- Regression test that fails without the change, for every defect fixed.
- Failure-path and boundary tests for changed behavior. Force each failure
  mode of section 5 that applies, or list it as not tested, with the reason.
- Concurrency or race tests when shared state or ordering changes.
- Property-based or fuzz tests for parsers, calculations and invariants
  over wide input spaces.
- Contract or compatibility tests when an interface others consume
  changes; migration tests on realistic data shapes.
- Before-and-after measurements when a hot path, query or allocation
  pattern changes.

A test counts for a criterion only if it would fail when the criterion is
violated:

- It drives the condition it names. Force orderings with barriers, fake
  clocks or injected failures, not sleeps or luck.
- It asserts observable behavior, not that the code ran.
- A regression test was seen failing on the defective code under the rule in
  the global AGENTS.md (it builds, runs, and fails on the expected assertion),
  or is marked "not shown". When runs are permitted, also mutate a critical
  guard in a temporary copy and watch the test fail.

Find the applicable gates with the project-onboarding helper:
`python3 -I ~/.pi/agent/skills/project-onboarding/scripts/quality_gates.py --repo . --changed-files <paths> --risk <tier>`.
It lists relevant and possibly relevant gates and every gate required
before merge; it never decides that a gate is unnecessary. Static
detection is not evidence that anything passes.

Keep one traceability table, created before implementation and filled
in as evidence arrives:

| # | Acceptance criterion | Source | Invariant | Implementation (file:symbol) | Verification method | Evidence | Result | Uncertainty |
|---|---|---|---|---|---|---|---|---|

- Result is pass or fail, or a status from the global AGENTS.md.
- Evidence is the command and its outcome, a test name, or a file:line;
  "should work" is not evidence.
- Store the table in the ledger: criteria and invariants under
  Objective, the filled table under Tests run. Keep entries one line
  each; the ledger is injected only up to 12,000 characters, so link to
  long outputs instead of pasting them.

## 8. Independent review

Follow Independent Review in the global AGENTS.md. Include the acceptance
criteria, the invariant table, the base ref and diff command, and the test
and gate results. The `/review-change` prompt lists how to collect them.

If the change touches an entry point, outside input, login, access rights,
secrets or personal data, include these instructions in the same review task:

1. Keep the independent engineering review. Also read
   `~/.pi/agent/skills/security-audit/diff-review/instructions.host.md` and
   apply its full method before `## Output` to the diff. For this security
   check use read and search only. Do not start a full audit.
2. Return one final answer with two sections. Under `## Engineering review`
   give the role's usual report, including coverage and gaps. Under
   `## Security review` give only the single JSON object required by
   `## Output` and the adjacent `review-schema.json`, without fences or
   commentary. The JSON-only rule applies to this section alone. List any
   unchecked security scope in `not_reviewed`.

As parent, check the returned result, not just dispatch. Report a failed
reviewer as failed and both reviews as unverified. Otherwise check each
section separately. Require the engineering report and parse the entire
security section against the schema. Report missing, malformed, truncated
or incomplete results as unverified, including gaps in `not_reviewed`.
An empty findings list alone does not establish coverage. Report both
outcomes and independently verify every finding before acting on it.

## 9. Production readiness (deployment-affecting changes, or on request)

Report ready / not ready / not evaluated, with reasons:

- Configuration validated at startup; safe defaults.
- Compatible with the previous version during a rolling deployment;
  migration and deploy order; rollback path.
- Feature flag for risky behavior where the project uses them.
- Structured logs with correlation identifiers, metrics for new paths,
  no secrets or personal data in logs.
- Health and readiness checks; timeouts and limits configured.

## Before declaring completion

Re-read the traceability table and report every row with its status
and evidence as the global AGENTS.md defines them. A row without evidence is
"unverified", whatever the code looks like.
