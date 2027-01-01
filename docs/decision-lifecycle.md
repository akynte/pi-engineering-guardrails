# Decision lifecycle

The intended policy is that an unanswered, cancelled, or ambiguous question remains unresolved. A confirmed answer applies only to the question and scope the user actually confirmed. Withdrawal and revocation are distinct lifecycle events. Delegating a proposal to an agent does not itself confirm the proposal.

```mermaid
stateDiagram-v2
    [*] --> Open
    Open --> Confirmed: explicit user answer
    Open --> Delegated: user asks for a proposal
    Delegated --> Open: proposal needs confirmation
    Open --> Withdrawn: user withdraws question
    Confirmed --> Revoked: user revokes answer
    Revoked --> Open
    Open --> Open: cancel, ambiguity, or no answer
```

This diagram describes the intended semantics. It will be treated as implemented only where the published extension and tests demonstrate the transition.
