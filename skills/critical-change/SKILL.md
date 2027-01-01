---
name: critical-change
description: Proportional analysis for consequential software changes, including requirements, invariants, impact, failure paths, and verification.
---

# Critical change analysis

Use this workflow when a change affects persisted data, authorization, concurrency, public contracts, deployment, architecture, or another consequential boundary. Keep routine changes proportionate.

## Establish intent

Summarize the requested behavior and list checkable acceptance criteria. Separate user-approved requirements from observed behavior and assumptions. Find facts in the repository before asking questions. Ask the user when a business rule, access policy, destructive effect, or other consequential choice remains open. Silence and cancelled questions do not authorize a choice.

## Inspect and assess

Trace the entry point through affected state and callers. Identify relevant invariants, interfaces, persisted formats, configuration, and downstream consumers. Consider invalid input, retries, duplicate calls, interruption, partial failure, concurrency, and rollback when those apply. Do not require high-risk ceremony for a small, reversible change.

For affected code, consider ownership and authorization, tenant boundaries, input validation, data integrity and transaction boundaries, idempotency and races, API compatibility, resource limits, error handling and recovery. Check maintainability, testability, and simpler alternatives without adding abstractions or numerical targets without a requirement. Trace each finding to affected code or tests.

When diagnosing a defect, reproduce it when feasible, trace the cause through current code, and check relevant sibling paths. Fix the cause rather than suppressing an error or masking a symptom.

## Plan verification

Map acceptance criteria and important invariants to observable evidence. Include regression checks for defects and applicable boundary or failure cases. A command that was dispatched is not proof it passed. A review that was requested is not proof it completed. Report failed, incomplete, skipped, and unrun checks explicitly.

## Review and report

Use an independent review for changes whose consequences or uncertainty warrant it. Keep engineering findings separate from any structured security-review output contract. Validate that each review is complete and parseable before describing it as successful. Independently verify material findings.

When a security reviewer is asked for JSON-only output, scope that format to the security section only. Require one complete JSON object and validate the entire object against [`security-review-result.schema.json`](../../schemas/security-review-result.schema.json). Report a failed dispatch or incomplete review as unverified; missing, malformed, or truncated JSON is not a successful review. An empty findings array alone is not evidence of coverage. Include review coverage and gaps in the engineering section.

Report what changed, evidence collected, remaining gaps, and whether each behavior is deterministic or model-dependent. Never claim production readiness or guaranteed correctness from guidance alone.
