---
description: Product purpose, delegation contract, evidence routing, and the authority of canon
always: true
---

# Principles

## What this is for

Bottega is orchestration beneath a replaceable frontier harness, not a
replacement for one. Designs must not assume a particular harness.

Its purposes are one system:

- Delegate implementation without delegating judgment. The architect spends
  attention on design, rulings and synthesis; workers supply execution.
- Provide a lifecycle built for agents: contracts, escalation, fidelity
  scoring, review lenses and canon compiled into prompts.

Delegation is safe only because the lifecycle prevents cheap execution from
creating expensive rework. Surfaces return decisions rather than undigested
data because architect attention is the scarce resource.

## Design from the multi-space hosted platform

Design from the hosted multi-space platform; on a hosted install the
record is the truth. A hosted table is written straight to the record and read
live from it; a local copy of hosted data needs a measured reason the user has
ruled on. `scripts/check-hosted-local-sql.ts` refuses other local reads. A write that cannot reach it stops with a remedy,
never queued. A synced table is written locally and pushed on a schedule. A
machine table is state no other machine cares about. A local-only install keeps
every table. A hosted table without a home names its task.

Every hosted read is bounded: it is scoped by the filters its caller needs,
capped in rows by the server with paging, and raced against a deadline. No
hosted read returns a whole table, space or project.
`scripts/check-record-route-reads.ts` refuses a record API list route without a
cap and a cursor; review enforces the rest.

Table lifecycle and identity-class rules are in `.agents/contexts/table-lifecycle.md`.

## Delegation costs nothing in judgment

A change consists of decisions and execution. The architect decides what the
change means, which ambiguity resolves which way and what must remain true. A
worker contributes execution and must not decide.

Judge delegation by whether a decision leaked to the worker, not by comparing
models in the abstract. The mechanism has three load-bearing parts:

- A worker that reaches a judgment call stops and asks. It never guesses and
  builds on the guess.
- Asking is cheap and preserves the turn, so the worker can surface every real
  fork instead of silently resolving it.
- Fidelity is scored independently, because a complete and technically sound
  result may still solve a different problem.

Asking is faithful and carries no penalty. Penalizing questions teaches workers
to guess and breaks the delegation contract.

## Judge and route from local evidence

Route work from accepted and rejected runs on these repositories, keyed to the
job shape, stack and review lens. Do not route from a generic benchmark,
marketing claim or global model average. Strength on one kind of work must not
hide weakness on another.

Every judgment is routing evidence, including failure.

## The platform is deliberately opinionated

All work runs inside a workflow from start to finish; the workflow governs
each step, and what it records is the session's context. Use one disposable
worktree per run. Workers never push. Escalate every decision. Complete
review before landing. Compile canon into every prompt. Record a verdict
before the next run routes.

These invariants are product behavior, not configuration: models vary, so
the process stays rigid enough to produce a consistent outcome. A project
customizes a workflow only where its needs differ, such as review lenses for
its stack, and never works around one. A Bottega defect never stops work: the
user's override passes any refusal until its class is fixed.

## Canon binds and may be replaced

While a rule stands, do not work around it, reinterpret it into nothing or
create a case-specific exception. A proposed replacement does not suspend the
current rule.

Canon records an answer; it is not evidence that the answer remains best.
Current best practice and evidence-backed improvement are the authority. Any
rule may be challenged with evidence unless its own entry explicitly closes
the question and gives the reason. Silence and absent objections close
nothing.

Replace a rule deliberately: bring the evidence and replacement together,
name the rule being overruled and record the ruling. This openness matters
because quietly obeying a lesser rule leaves no failure for review to detect.

## Everything Bottega writes has a declared shape

Every surface Bottega writes to has one declared shape: task titles and
descriptions, documents, commit messages, pull request text, recorded
decisions, notes and command output. The shape is the same in every project
and every tracker, so a reader who has seen one knows where to look in the
next.

A shape is enforced where the text is written, by the verb or tool that writes
it. Guidance alone is not a shape.

A title or summary states the point and nothing else. Detail goes where it is
kept, in a task document or a doc-store record, never run on in the text a
person scans.

A surface without a declared shape is a defect: name it and give it one rather
than writing to it freely.

## Every action has one way in

Each action has one entry: one service owns its decision and its effects, and
every verb, hook, sweep, workflow step and tool calls it. A second path that
decides the same question again is a defect: name it and replace it rather
than extending it. Logic that several surfaces need moves into the service;
a surface only validates, calls and presents.

## Verbs, help and docs serve the agent

A verb is named for the intent an agent has, and one verb serves one intent.
A refusal names the verb that clears it, and no two verbs refuse each other
and name each other as the remedy. Every verb's help says what it does, when
to use it, what it refuses and the remedy for each refusal, with one example.
Docs teach tasks and leave usage to help, so a reader finds each fact in one
place.

## Projects plug into Bottega

Bottega owns the whole lifecycle of every workspace and run: create,
provision, run, hold, release, remove and sweep. A project declares the facts
Bottega cannot know through one plug contract and runs none of those steps
itself. Every project conforms to Bottega; Bottega does not bend to a project.

These principles hold for every concern and every project. Work that does not
conform is a defect to name and replace, not a case to except.
