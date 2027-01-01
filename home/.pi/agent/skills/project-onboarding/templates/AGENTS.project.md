# <Project name>: agent notes

<!-- Every statement cites its source file. Unknowns: TODO(confirm): <question>.
     Keep under ~150 lines; link to documents instead of copying them. -->

## Purpose

What the system does, for whom, and what failure costs (money, data,
availability, compliance). Source:

## Technology stack

Languages, frameworks, runtimes and data stores with the versions the
project pins (cite the manifest or toolchain file).

## Repository map

- `path/` — responsibility. Owner if known.
- Generated, vendored and data directories to exclude from searches
  (grep glob '!dir/**'):

## Architecture boundaries

- Layers or modules and the allowed dependency direction.
- What must not import what; where shared contracts live.
- Reference: architecture document / ADR index.

## Important execution paths

- <Operation>: entry point → key steps → persisted effect / emitted
  events (file:symbol for each step).

## Business invariants

Confirmed (cite spec, ADR, test or owner):

- 

Observed in code, unconfirmed:

- 

## Data ownership

Which service or module owns each table, topic, bucket or cache; who may
write; retention and deletion rules.

## External contracts

APIs, events, schemas and files consumed or produced by others;
compatibility policy (versioning, deprecation); generated clients and
how to regenerate them.

## Build and test commands

- Build:
- Unit tests:
- Integration tests (required services, environment variables):
- Race / concurrency:
- Lint / format / type check:
- Regenerate code:

## Quality gates

Generated with `quality_gates.py` and checked by hand. For each gate:
command, working directory, source (file:line), and status
(verified <date> / failing / not run).

- Required in CI (in order):
- Project-defined local gates:
- Documented manual gates:
- Known missing gates (decided not to add, or planned):

## Generated artifacts

What is generated, from which input, by which command; never edit
generated files by hand.

## Known operational risks

Fragile areas, past incidents, slow or flaky tests, capacity limits.

## Verification requirements

Project-specific evidence required before a change is complete (for
example: migration tested against a production-sized copy, contract tests
for public APIs, tests that try to break security-sensitive modules).

## Deployment constraints

Deployment method and order, rolling-deploy compatibility, migration
policy, feature flags, rollback procedure, environments.

## Reference documentation

- 
