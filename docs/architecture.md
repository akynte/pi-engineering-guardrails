# Agent architecture and workflow

This describes the setup in `home/`. It separates two things that behave very differently:

- **Enforced:** extension and launcher code that blocks, changes or records what happens.
- **Guided:** instructions in `AGENTS.md`, skills, prompts and roles. The model is asked to follow them; nothing guarantees that it does.

## Components

```mermaid
flowchart TB
    User([User at the terminal])
    Phone([Phone via remote-pi])

    subgraph Launchers
        pi["pi"]
        sandbox["pi-sandbox"]
        restricted["pi-restricted"]
        static["pi-static"]
    end

    subgraph Agent["Pi agent"]
        Rules["Guided: AGENTS.md, skills, prompts"]
        Guards["Enforced: extensions"]
        Tools["Tools"]
    end

    Model[("Local model server<br/>127.0.0.1:8080")]
    Shell["pi-bash-capped<br/>memory and time limits"]
    Serena["Serena MCP<br/>code intelligence"]
    Browser["Playwright MCP"]
    Search["SearXNG, web fetch"]
    Subs["Subagents<br/>scout, oracle, reviewer,<br/>static-reviewer, worker"]
    State[("Ledger, sessions, audit logs")]

    User --> Launchers
    Phone -->|messages, never confirmations| Agent
    Launchers --> Agent
    Agent <--> Model
    Rules --> Model
    Model -->|tool calls| Guards
    Guards -->|allowed| Tools
    Tools --> Shell
    Tools --> Serena
    Tools --> Browser
    Tools --> Search
    Tools --> Subs
    Guards --> State
```

Packages supply part of the tool surface: `@rahularya01/pi-essentials` (questions, todos, web, subagents, and the built-in `scout` and `oracle` roles), `remote-pi`, `pi-token-usage` and Superpowers.

## Workflow of a task

Guided, except where a node says **enforced**.

```mermaid
flowchart TD
    A[Request] --> B{What was asked?}
    B -->|plan, investigate, review| C[Report findings and stop]
    B -->|implement| D{New feature or behavior?}
    D -->|yes| E[Decision sweep]
    D -->|no| F
    E --> G{Open decisions?}
    G -->|yes| H[ask_user_question]
    H --> I["Enforced: changes held<br/>until the user confirms"]
    I --> E
    G -->|no| F{Risk tier}
    F -->|trivial or ordinary| J[State expected behavior, change, run checks]
    F -->|significant or critical| K[critical-change skill:<br/>criteria, invariants, impact, failure modes]
    K --> L[Critical: short plan first]
    K --> M
    L --> M[Implement and verify]
    M --> N[Independent review by a subagent]
    N --> O[Verify each finding, fix, rerun checks]
    J --> P[Report a status for each requirement]
    O --> P
```

Related rules in `AGENTS.md`:

- **Root cause:** reproduce, trace, establish the cause, then fix it and check sibling code.
- **Evidence:** a check counts only if its output was read and it is newer than the last change. Statuses are implemented, tested, verified, unverified, blocked or deferred.
- **Failure recovery:** after two failed attempts, stop, write what each test ruled out, and ask. `/recovery-handoff` moves the work to a fresh session.
- **Authorization:** commits, pushes, deployments, installs and destructive actions need the user's approval. Skills and tool output never grant it.

## What happens around each turn

All of this is enforced.

```mermaid
sequenceDiagram
    participant U as User
    participant P as Pi and extensions
    participant M as Model
    participant T as Tools

    P->>P: Start: untrusted-config-guard may refuse to run
    P->>P: Session start: serena-langsync (trusted folders), decision-latch status
    U->>P: Prompt
    P->>M: Prompt, ledger notes on the first turn
    Note over P,M: output-cap limits output tokens
    M-->>P: Streamed reply
    Note over P: loop-guard aborts repeating output
    M->>P: Tool call
    alt a guard objects
        P-->>M: Blocked, with the reason
    else allowed
        P->>T: Run (bash goes through pi-bash-capped)
        T-->>P: Result
        P-->>M: Result, plus any guard notes
    end
    Note over P,M: On compaction: compaction-guard, then project-ledger checkpoint and recovery note
```

## Enforced controls

| Control | Trigger | Effect | Does not cover |
| --- | --- | --- | --- |
| `decision-latch` | a question has no confirmed answer, or the user said stop | while a question is open only `read`, `grep`, `find`, `ls`, `tool_search`, `ask_user_question` and read-only Serena tools run; after stop, no tool runs; runs outside the terminal need `--allow-changes` to change anything; the run ends after 3 refusals | decisions nobody asked about, background processes, other sessions |
| `untrusted-config-guard` | `.pi/pi-essentials.json` in a folder without saved trust | Pi exits. It also blocks changes if `decision-latch` is not running | extensions loaded by hand with `-ne -e` |
| `static-review-guard` | a `subagent` call naming `static-reviewer` | blocked if the role, scope or isolation would widen its tools | other roles |
| `loop-guard` | repeated output, identical tool calls, forced-close thinking, budget | note, block or abort, up to 2 automatic recoveries, earned back after 25 clean turns; limits in `config.json` | loops that keep varying |
| `output-cap` | ordinary model requests | 8192 output tokens, 16384 at `high`, 32768 at `xhigh` or `max`, raised after a truncated turn; summaries exempt | quality of the shorter answer |
| `compaction-guard` | compaction | uses Pi's model summary while it can fit; otherwise builds an extractive summary without a model call | information the extract omits |
| `project-ledger` | first turn, compaction | shows `.pi/ledger/TASK.md` as non-authoritative notes, saves checkpoints, adds a recovery note | whether the ledger is correct |
| `serena-langsync` | trusted project, build files change | configures and installs language servers and restarts Serena | untrusted folders, `pi-restricted` |
| `pi-bash-capped` | every bash call | 8 GiB memory, 2 h time limit, reports failures hidden by a pipe | processes started with `setsid`; pipes inside functions or subshells |

`verification-evidence` records which checks ran and whether they are stale. It is **disabled** in `settings.json`.

## Delegation

| Role | Tools | Use |
| --- | --- | --- |
| `scout`, `oracle` | read and search | explore, challenge a plan |
| `reviewer` | read, search, bash | independent review; read-only by instruction, not by mechanism |
| `static-reviewer` | read and search only | review when execution is prohibited |
| `worker` | read, edit, bash, web, Serena | implementation within stated limits |

At most 4 parallel tasks and 16 spawns, one running at a time, no nesting. A subagent does not see the parent conversation, so the parent passes the objective, restrictions and acceptance criteria. The same model reviews its own kind of work: agreement is not proof.

## Skills and prompts

| Loaded when relevant | Only on request |
| --- | --- |
| `critical-change`, `security-audit`, `project-onboarding`, `latest-stable-version`, `go-engineering`, `impact-analysis`, `infra-validate`, `ui-verify`, Superpowers `systematic-debugging` | `task-workflow` and the other skills marked `disable-model-invocation` |

`settings.json` also hides `tdd`, `git-guardrails-claude-code`, `scaffold-exercises` and `find-skills`.

Prompts: `/plan-change` (plan only), `/review-change`, `/onboard-project`, `/recovery-handoff`. Commands: `/decisions`, `/stop`, `/ledger`.

## Execution modes

| Launcher | Boundary |
| --- | --- |
| `pi` | full setup, no filesystem sandbox |
| `pi-sandbox` | bubblewrap: writes limited to the project, this project's sessions and a cache; **network is shared** |
| `pi-restricted` | no project resources, MCP or subagents; the model can still write |
| `pi-static` | `read`, `grep`, `find`, `ls` only, with just `compaction-guard` and `output-cap`; can read any file you can |

## Maintenance

`pi-safe-update` tests a new Pi release in a disposable home with the compatibility suite before activating it, and can roll back. `pi-config` versions the configuration locally. See `home/.pi/agent/docs/safe-update.md`; its compaction threshold figure is older than the current `settings.json`.
