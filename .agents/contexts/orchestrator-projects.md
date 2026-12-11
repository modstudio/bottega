---
description: Project registration, resolution, declared facts and stack-scoped routing.
paths:
  - orchestrator/src/**/projects.ts
  - orchestrator/src/**/project-commands.ts
---

# Projects are rows, not literals

Resolution is by **containment**: a worktree under a registered checkout resolves to its project with no special case, and the longest path wins so nesting resolves inward. Anywhere unregistered is `null` rather than a guess.

**One guess survives, deliberately.** The metric still recovers a numbered clone from the path, because another machine checks out repositories that are the same repo under a different directory name and will never be registered here. It is a fallback for paths the register does not answer, not a second source of truth.

The register seeds itself once from the run history. That is **data, not code**. A fresh checkout elsewhere has no history and seeds nothing. On a signed-in machine, sign-in and `bottega machine config machine init` register each new hosted project checked out at `projects.clone_root`; anything else starts with `bottega project add`.

**The stack is why this is not merely tidying.** Agents are not uniformly good, and a router keyed only on job type averages strength on one stack and weakness on another into a number true of neither. Stack rather than project so two apps on the same stack pool their evidence.

**Narrowing needs two proven agents on that stack.** One is not a comparison; it is a smaller evidence base for a decision that would have been made anyway, and it is actively worse — an agent with many job-wide judgments and few here is demoted to unproven and loses to whichever reached `MIN_SAMPLE` on this stack first. Below the bar, job-wide evidence answers exactly as before, and `bottega agent pick` says which it used.

# Project facts are declared, not inferred

The orchestrator is project-agnostic. Every fact that differs by project belongs in that project's register row, declared in a shape the dispatcher can read and act on — not in orchestrator code, not in checked-in markdown, and not buried inside a string that something later greps.

**An inferred capability fails at the moment of use; a declared one fails at registration.** Registration checks the declared landing branch against `HEAD` and any canon integration-branch rule; pull requests target the landing branch, never a configured production branch.

The reverse mistake is still the same defect. A fact that does not vary by project must not be copied into project settings. Tracker tool names follow from the tracker protocol the register already records, so they belong to the shared protocol adapter rather than to every project using it.

The test is whether the fact varies **by project**; if it does not, it does not belong in a project row however project-shaped it looks. If the dispatcher must act on it — decide that something is possible, refuse early, or describe a capability honestly — it must be readable rather than deduced. Its shape is the smallest one that answers what the dispatcher actually asks.

