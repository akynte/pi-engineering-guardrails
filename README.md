# Pi Engineering Guardrails

Engineering workflows and explicit human decision controls for the Pi coding agent.

This experimental Pi package is intended to help coding agents find missing requirements, keep consequential human decisions explicit, and verify changes against agreed criteria. It does not guarantee correctness or replace engineering judgment.

> **Status:** experimental, not yet published. The extension code and tests are under extraction and compatibility review; feature claims below remain provisional until the package checks finish.

## Installation

The initial supported installation method will be Pi's Git package installer:

```sh
pi install https://github.com/akynte/pi-engineering-guardrails
```

This URL becomes installable after publication. This package is not currently available from npm.

Pi packages execute extension code with the user's permissions. Review the source before installing it. See [Security model](docs/security-model.md).

## Capabilities under review

The current source tree includes implementations or guidance for these areas. Some extensions still have integration or portability work in progress:

- Human decision tracking, including unresolved, cancelled, delegated, withdrawn, and revoked decisions.
- Structured questions with explicit cancellation semantics.
- Requirement discovery and proportional change analysis.
- Session continuity and recovery guidance.
- Tool restrictions for selected decision and review workflows.
- Verification evidence and honest completion reporting.
- Optional integrations with Pi packages and tools.

Current evidence covers unit and mocked project-ledger recovery tests for decision-state and ledger logic. It does not yet validate the complete package in a clean Pi installation.

| Capability | Mechanism | Current boundary |
| --- | --- | --- |
| Decision state | Deterministic session-history logic and tool-call guard | Needs a compatible structured question tool to collect answers |
| Question UI | Pi custom tool with sequential choices and cancellation | Interactive Pi UI required; only one option can be selected per question |
| Project ledger | Deterministic selection and recovery logic plus Pi extension | Reads and writes project ledger state only through the documented command/workflow |
| Compaction recovery | Deterministic preflight and extractive summary, Pi extension | Model compaction and provider behavior remain outside the guard |
| Loop detection | Deterministic counters and repetition checks | Opt-in with `PI_LOOP_GUARD=1`; thresholds are configurable |
| Output cap | Deterministic request adjustment | Opt-in with `PI_AGENT_MAX_OUTPUT_TOKENS`; provider semantics vary |
| Verification evidence | Structured observations from supported tool results | Does not decide whether the selected checks are sufficient |
| Static review guard | Deterministic tool-call restrictions | Requires an optional subagent integration and user role configuration |
| Pipeline failure notice | Optional Bash `BASH_ENV` integration | Limited to supported simple pipeline forms; does not alter exit status |
| Engineering workflow | Pi skill instructions | Model-dependent; not enforced by code |

The [architecture](docs/architecture.md) and [limitations](docs/limitations.md) documents distinguish deterministic extension behavior from guidance that depends on the model.

## A typical change

For a feature that can alter who is charged or what data is removed, the workflow can ask for the unresolved policy, keep the answer tied to that question, inspect the current code and tests, and record what verification actually ran. The user supplies the business rule; the extensions can track the answer and block selected tool calls while the answer remains open. Requirement discovery and the adequacy of the tests still depend on the model and human review.

Illustrative simulation, not recorded model output:

```text
Agent: May a provider have overlapping appointments?
      [Allow overlaps] [Reject overlaps] [Ask me later]
User: cancels
Guard: The choice remains unresolved. Reads and questions are allowed; writes are held.
User: Reject overlaps
Guard: The answer is recorded for this question. Work can resume within that scope.
```

## Configuration and removal

See [configuration](docs/configuration.md) for opt-in controls, [installation](docs/installation.md) for install and removal commands, and [compatibility](docs/compatibility.md) for the current verification boundary. Loop detection and output caps are disabled unless explicitly enabled. The decision guard runs with this package's question tool or a compatible tool registered earlier in the session.

See [component coverage and exclusions](docs/components.md) for the extraction boundary.

## Development

Use Node.js 22.19 or newer. Run `npm test` for the local test suite. Tests must not depend on a user's Pi configuration, credentials, services, or model provider. Additional package and clean-install checks are being added before release.

## License

Original components are licensed under MIT. Third-party components retain their own licenses and notices; see [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md).

## Development note

The package was extracted and adapted from the maintainer's local Pi setup with AI assistance. No private conversation, model reasoning, or personal project data is included.
