---
title: Start the task
stage: plan
lifecycle: open
floor:
  - tracker-transition
  - descendants-closed
outcomes:
  - epic-done
  - no-ship
  - ready
expectedStatus:
  - "{{tracker.states.active}}"
  - "{{tracker.states.done}}"
jobs: [implement]
dispatch: required
dispatchWaivedBy: [no-ship, change-built]
autonomy: auto
needs:
  - tracker
---
Read the current state and assignee with `{{tracker.actions.get}}` immediately before changing the task rather than trusting an earlier copy. Keep the assignee that read returns. When the task is unassigned, follow the assignment rule in the project's own canon under its task-lifecycle rules. When the project's canon states no assignment rule, leave the task unassigned and say so in the step's closing note. Use this project's tracker to move the task into its `{{tracker.states.active}}` state with `{{tracker.actions.status}}`, then read it back with `{{tracker.actions.get}}` after changing it.

<!-- legacy -->
When the task's scope no longer fits the current mode after the task is written, abandon the cursor with `bottega workflow abandon --cursor <cursor> --reason "<why the mode no longer fits>"`, then compose `plan-task` again in the fitting mode with the existing task key passed as its `key` argument.
<!-- end -->

When the task has children, it is an epic. Dispatch nothing for the epic itself. Queue its children for this session with `bottega workflow queue <child> --session <name> --project {{project}}` and start them lazily with `bottega workflow start-child --cursor <cursor> --project {{project}} [--task <child>]`; each child gets its own cursor and ships independently. Keep this epic cursor on `start` until every descendant is done or dropped and the epic itself has been moved to the tracker's done state. Then close this step with `bottega workflow next --cursor <cursor> --task {{key}} --outcome epic-done`; the evidence is the epic read back as active or done with every descendant done or dropped.

<!-- legacy -->
Never hand the epic to `ship-task`.
<!-- end -->

The rest of this step applies only when the task has no children.

When the leaf task will not be built because no change ships (the work is already done, or its record is evidence only), dispatch nothing. Move it to the tracker's done state with `{{tracker.actions.status}}`, read it back with `{{tracker.actions.get}}`, and close this step with `bottega workflow next --cursor <cursor> --task {{key}} --outcome no-ship`; the evidence is the task read back in the done state, and the close is refused while it reads back in any other state with no change committed on the task branch. Skip the rest of this step on this path.

<!-- legacy -->
After the tracker read-back proves the task reached the active state, dispatch the implementation with `bottega workflow dispatch implement --cursor <cursor> "Implement <key> as the task and its <key> Plan document record it."`; the implementation run builds the change and provisions its own worktree. Keep this step open while that run builds. Collect its result, read and judge the delivered change, and record its score. You may instead build the change directly on the task branch.

This step is done when the change is committed on the task branch, built by a run or directly. A run you did dispatch must still finish and be scored. Choose ship-task's mode by its entry question: use `full` when the change goes on past the merge through the project's release rungs, or `merge` when it stops at the merge. For a run, run `bottega tree open <implementation run>` first; then hand the still-claimed task to shipping with `bottega workflow handoff ship-task --mode <full|merge> --cursor <cursor> --task {{key}} --arg key={{key}} --arg branch=<the change's branch> --arg worktree=<its worktree path, which tree open prints for a run> --reason "build done"`; do not close it with `bottega workflow next`.
<!-- end -->

<!-- flow -->
When the tracker reads back active, close with `ready` so the next step carries the work. Feature and fix work goes to `build`. An operation goes to `confirm-write`.
<!-- end -->
