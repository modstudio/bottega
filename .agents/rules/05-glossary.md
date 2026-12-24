---
description: Vocabulary shared by orchestration prompts and canon
always: true
---

# Glossary

**User** — the human who owns this install and makes its rulings; never an agent or session, even one prompting you.

**Architect** — the agent session that designs a change, rules on its questions, and judges the result; it answers to the user.

**Worker** — the agent a run starts to execute a specification; it never decides, and asks the architect instead.

**Run** — one bounded execution of a job by an agent, recorded for judgment.

**Chain** — a root run and its turns; the root holds the outcome, last turn's state and last agent-work failure.

**Turn** — a later row in the same conversation, created when a run is answered, retried, or continued.

**Job** — a named work shape that declares the capabilities and working set its agent needs.

**Pack** — the prompt material compiled for an agent from its project and job canon.

**Lens** — one narrow, named review viewpoint with a stable identity, one question, and explicit exclusions.

**Review tier** — breadth and round budget from path risk and size, one lower at size `0` except `firm`.

**Fidelity** — whether a writing job's change built what its specification asked for.

**Escape** — an outside change that overlaps a run's own diff and so blocks its chain from landing.

**Worktree** — the disposable checkout that isolates a run and bounds what its agent may write.

**Recipe** — a project's own templates for provisioning and releasing a writing worktree.

**Claim** — any recorded pointer to a resource, whether or not its participant is alive.

**Record** — the hosted system of record: evidence arrives by idempotent outbox sync; hosted-only data goes through its services.

**Note** — an observation, one point line with optional evidence, whose project, run, branch, session, commit and file anchor are derived when filed.
