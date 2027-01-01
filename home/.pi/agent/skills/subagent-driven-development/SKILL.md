---
name: subagent-driven-development
description: Execute a plan with one subagent per task (Superpowers, run only on request).
disable-model-invocation: true
---

Read `~/.pi/agent/git/github.com/obra/superpowers/skills/subagent-driven-development/SKILL.md` and follow it; resolve its relative paths from that directory.

Where it conflicts with the user's request or the global AGENTS.md, AGENTS.md and the user win:
no commits, branches, worktrees or plan files without authorization, no tests when they are
prohibited, never delete working code because its test came later, and use only the installed
subagent roles (scout, oracle, reviewer, worker).
