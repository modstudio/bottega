---
description: The drain loop, filing, inline fixes, trips and what to delegate.
paths:
  - orchestrator/src/**/review*.ts
  - orchestrator/src/**/lens*.ts
  - orchestrator/src/**/issue.ts
  - orchestrator/src/**/issue-report-fields.ts
  - orchestrator/src/**/contract.ts
---

# A drain loop

## Start

A drain loop starts from a `bottega task list` snapshot. The sessions working it split that board by cluster, give every task one owner, and send the split. Dispatch stays within the lens and local-gate capacity available to drain it. Read every branch's tier from `bottega review tier` before dispatching any lens, because the tier sets the review budget rather than ratifying it afterwards.

## Filing

A finding becomes a task only when it blocks admission or was observed in a real run that cost real time. Fix anything smaller inline on the branch that surfaced it, or reject it in triage as `below-bar` and put the reason on the review row; filing every observation is a loop that cannot end. A mechanism gap seen once belongs as a comment on the nearest existing task. Seen twice with cost, it has earned a task.

Inline is the default for anything smaller than a task, and it applies to what a session finds while working, not only to review findings. An issue that fits in one commit the architect can read quickly is fixed on the branch at hand, or on a fresh branch cut at trunk and submitted the same hour at tier `0` or `1`, with no new task: the commit carries the key of the task at hand, because the commit-msg hook refuses a subject without one, and its message names what was fixed and why. The gate still runs. Two limits: an inline fix never touches a path under a freeze, and an inline fix that grows past one readable commit was a task all along — stop and file it.

## Tripped

When an agent or gate trips — a harness refusal, lockout, dead resume, or unrelated gate failure — ask one bounded question, answered quickly and not studied: **has this class tripped before, or did two checks collide?** If no, patch it now: one worker, one round, the violated invariant named in the spec, no new task, committed under the key of the task at hand, then move on. If yes, step back: name the mechanism and the broken or missing invariant, then fix the class at the core once under one task. Every further instance is a comment on that task, never a task or patch: a trip files zero tasks or one, never a chain. Record the decision and one-line reason on the nearest task before dispatch. Answer from the record, not memory: `bottega run search` reads score notes, rulings, review findings, and saved outputs; run it and the task duplicate search on the trip's one-line description, then read what past tasks established before deciding. A hit is the class task: comment there and decide whether to patch or step back from its record, not by re-deriving it. One patch of a mechanism is allowed; a second aimed at it is the signal to step back.

## Review

The project's review declaration decides the applicable lenses, and the always-on review budget governs rounds. Read every lens of a tier-`3` round before writing their single fix round, because acting on half the review defeats the pair.

## Admission

Run the local gate on the reviewed branch, push it, and open a GitHub pull request. CI runs the suite and GitHub's merge queue admits the pull request, squash-merging so checkpoint commits fold. Merge conflicts, including migration-journal collisions, are resolved in the branch and gated again. Merge with `bottega pr merge`; it moves the main checkout through `bottega machine update`. Carry a still-valid review pin rather than re-lensing it. Rebase a branch that has fallen behind trunk in the same breath as its resume or lens dispatch; the harness refuses a stale caller. A red gate is a real finding: fix it or report it, without a retry path that can turn the same failure green.

## End

The loop ends when the board is empty or every task left is held by a named person's ruling recorded on that task, or owned by another session's announced sequence. Follow the orch-status skill `CLOSE OUT` section: discard each landed run's worktree, remove its branch, close every landed task still open, and offer a resume brief. A session with unscored runs, unclosed landed tasks, or held worktrees has paused; it has not ended. The Stop hook closes out every terminal tree owned by the session. It releases eligible trees and their provisioned resources while branches survive. It reports the command that clears each hold due to live use, unique work, or the landing and hook tree rules.

# You file it, you fix it

Filing a task is not a way to put work down. A session that discovers a defect while doing other work fixes it or delegates the fix in that same session; filing alone is reserved for work that is genuinely blocked or genuinely someone else's. A filed-and-unfixed defect is indistinguishable from a fixed one on the board.

# Delegate what is specifiable

The line is not "the architect designs, agents implement". It is **whether a spec exists yet**. If the work can be written down well enough that a worker could build it faithfully, delegate it. If the requirement is still forming in conversation with the person asking for it, keep it.

**Iterative work with the user does not go to an agent**, and front-end work is the clearest case. The user reacts to what they see, the next requirement comes out of that reaction, and each turn is small. Routing that through a worker adds minutes to a loop that should take seconds, loses the shared context of the thing both parties just looked at, and asks an agent to guess at taste — the one thing a spec cannot carry. The same applies to debugging while somebody watches, to tuning wording or layout, and to anything where the answer to "is this right?" is a person looking at it.

**Delegation is for work that has stopped moving.** Iterate until it settles, then delegate the next bounded chunk.
