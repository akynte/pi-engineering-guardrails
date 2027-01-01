# Architecture

Pi packages are collections of extensions, skills, prompts, and other resources described by `package.json`. This project uses that format so a user can install selected resources through Pi.

The source setup contains both deterministic extensions and model-facing engineering guidance. They have different guarantees:

| Mechanism | Can establish | Cannot establish |
| --- | --- | --- |
| Extension event and tool guards | Whether a matching Pi event is blocked or allowed by implemented code | That every relevant product decision was discovered, or that other processes and sessions are controlled |
| Session-derived records | What answers and lifecycle events the extension observed in the current Pi session history | That an unasked question was noticed or that user intent was interpreted correctly |
| Skills and prompts | A structured workflow the model can follow | Compliance, correctness, or complete review |
| Verification records | Evidence observed from supported tool results | That the chosen tests were sufficient or that unobserved work did not occur |

## Boundaries

Each extension should own one behavior and expose its policy as small, testable functions. Optional integrations must be detected or configured explicitly. No extension may silently treat a missing integration or failed check as success.

Installation loads executable code into Pi. Package resources must not write into user configuration during installation. Project-local state, if a feature needs it, must be documented and reversible.
