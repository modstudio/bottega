---
description: Project worktree lifecycles, read-only clones, recipes and cleanup ownership.
paths:
  - orchestrator/src/**
  - orchestrator/hooks/**
  - orchestrator/test/**
---

# A worktree belongs to the project

A project's lifecycle is managed with hooks, fully managed or plugged in (root entry). A writing run or landing tree requires a registered project, its hosted record destination and a task key to create a tree through a change. Worktree setup uses the tracked recipe or the recipe inferred from the project's lockfiles when available. Readers use the read-only checkout path, and writing canon evaluations use the built-in Git creator in their scratch repository.

`bottega tree refresh` fast-forwards a clean worktree to trunk and runs the recipe's repeatable `refresh` steps; it never rebases, and its refusal is a failure to report.

A `readsRepo` job without `writesRepo` does not use `create`, its branch template, seed resolver, or seed list. The system makes a `git clone --shared` of the main checkout, detached at the base with no remote, even when the project declares a writing recipe. Confined reviewers of a commit share a clone (`reader-tree-sharing.ts:readerTreeSharing`). Never register a store as an alternate of main: git skips objects an alternate holds, so removing that store corrupts main. Removal deletes a clone only after `worktree-remove.ts:readOnlyRemovalRefusal` passes, never by `git worktree remove`. `shared/git.ts:borrowedCheckoutFromAlternates` makes a clone answer its source checkout. `--seed` is refused; seeds belong to writing runs. `worktree.readonly_create` is declared, never inferred from `create`. It uses `{path}` and `{base}`, must produce a detached checkout of `{base}` whose objects borrow the main checkout's, must have no side effects on task state, and must provision nothing outside the tree. `worktree.readonly_remove` receives `{path}` only; writing-run `remove` and `sweep` are never used for it. `worktree.readonly_notes` is declared, never inferred. Without `readonly_create`, a read-only worker in a project with a writing lifecycle has files only; record suites that cannot start in `could_not_verify`, not as findings.

**Tracked recipe teardown.** `undo` and `verifyDown` may run after the tree is gone, from an empty directory: call `{main}/…` and derive targets from the tree name.

**Templates, not arguments.** Each project spells its own call. **How much database is the architect's call.** Where a project lists seeds and offers no default, the system refuses to invent one. `--seed` carries the project's whole spec through unchanged. Before a row exists, it asks `scripts/worktree resolve`: `0` accepts, `2` rejects, `1` could not be checked and is also a hard stop; no resolver means pass-through.

**The worker is told what it has, in the project's own words.** Verifying against a server already running tests a different branch, and it passes.

**One change tree, one setup.** A fresh run never shares a change: it skips one with a tree, a folder or another run's unfinished setup (`change-tree-create.ts:otherRunSetupUnfinished`). A continuation reuses a set-up tree without provisioning, and never resets or removes it. A release marks its tree `unknown` before the first undo, so a started release cannot be reopened. Every undo goes through `change-tree-undo.ts:undoChangeTree`, for the run `recipe-snapshot.ts:treeSetupOwner` names.

**A rebuilt tree starts from the newest known commit.** `tree open`, `run continue` and `run retry` weigh the recorded and pushed tips (`resume-tree.ts:resumeTreePlan`). A local branch only fast-forwards. When it is gone and the two tips have diverged, the pushed one opens if its commit is newer; otherwise the refusal names both. An unreachable origin falls back to the last fetched tip and says so.

# Cleaning up follows ownership

The worktree removal service renames the folder before clearing its Git registration and deleting it. Machine sweep retries pending deletion. Setup archives an unregistered leftover at the change's path before adding the tree. Setup clears a missing worktree's own locked registration. Sweep overrides interrupted locks only for the change that owns the path and preserves `kept-` entries for a decision after a removal refusal.

A run's tree closes when it terminalises. Close-out and `bottega machine sweep` release it unless a live participant or unique work holds it, or an open cursor or live run names it, barring tree remove, failed provisioning or landing (`closeOutIntentAuthority`). Close-out keeps a branch that holds work, for landing; releasing a change deletes a minted branch that is still empty. Sweep deletes a run-minted branch only when the prune classifier proves it landed or empty. A superseded branch leaves through `bottega tree branch dispose`, which archives it. A change closes under its lease when the close stage, landed work, a recorded branch disposal or the task status shows it has finished and no resource, local branch, live run, open cursor or unfinished later stage holds it. `bottega machine reclaim branch` requires the same proof for commits absent from trunk: a recorded tip proves identity, not landing. Close-out of an absent tree releases its ref guard and retained ref. Sweep retries held or failed terminal rows, reclaims grok trust for gone trees, and reports releases, absences and reasons. A finished conversation's sandbox goes with its tree. Automatic teardown removes only a run-labeled tree; it forgets an attached tree. Restore checks SQL table and constraint counts, not only exit status. Project sweeps run only if they honor `BOTTEGA_HELD_WORKTREES` or no live run, open cursor or safety keep holds a tree.

A folder whose run ownership cannot be named is held for the seven-day expiry window after its latest run or file activity, then moved whole to the existing archive unless a recorded pointer, live sharer, open cursor or process working inside still holds it. This includes close-out of a tree with an unreadable ownership marker, run-shaped registered worktrees, standalone clones and folders absent from Git's worktree registry; an unmarked registered worktree with an ordinary name remains owned by the project, while a worktree owned by another repository remains with that repository and neither expires. An expired registered tree that carries its own change lock goes through the change's release path when the hosted inventory records that change, and is unlocked and archived when it proves the change absent; every other lock keeps the tree. Owned Compose teardown removes only images carrying that tree's `com.docker.compose.project` label after down and resource inventory succeed.

**Architect trees are changes too.** `bottega tree create` needs a task key and an agent session, and claims a fresh change as a writing run does; `--name` only labels it. Ending a reply keeps the tree and its services; an explicit removal, a landing or a failed setup releases them. Every creator records ports and databases through `recipe-claim-recorders.ts:recipeClaimRecorders`, because a hand-written recorder loses the port block.

**A release deploys from a detached checkout.** Releases and the canon mirror use `orchestrator/src/system-checkout.ts` to make and adopt detached checkouts at full commits, with no local branch or change. The mirror skips recipe setup. A run lease holds a live checkout, and close-out releases it after the job. Until the ownership marker exists, the Git lock reason proves the owner. Sweep adopts only an exact match and reports anything else.

**Land from a project-provisioned tree.** `bottega tree open <run>` opens an architect-owned tree on a finished run's branch through its change and the project's lifecycle. `bottega tree remove` releases it; sweep only when it is clean and landed. Never land from a hand-made `git worktree add`.

