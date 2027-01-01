---
title: Build the change
stage: implement
lifecycle: implement
floor:
  - recorded-artifact
jobs: [implement]
dispatch: required
dispatchWaivedBy: [change-built]
autonomy: auto
needs: []
---
Write an implementation specification that cites the approved task and plan. For a fix, include the diagnosis, before-fix reproduction, the affected cases, and what must remain true.

Dispatch `bottega workflow dispatch implement --cursor <cursor> "<implementation specification>"` or build the change directly on the task branch. Keep the step open while a dispatched run builds. Collect its result, read the delivered change, and score the run. Stop for a ruling when a design decision or a contradiction in the specification blocks the change.

Close when the change is committed to the task branch and every dispatched run is finished and scored. Record the change and the checks that ran. Give the branch and its worktree to the flow with `--arg branch=<branch> --arg worktree=<path>` on `bottega workflow next`.
