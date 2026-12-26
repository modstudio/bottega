---
title: Fix
stage: implement
lifecycle: implement
floor:
  - recorded-artifact
jobs: [issue-worker]
dispatch: required
dispatchWaivedBy: [change-built]
autonomy: auto
needs: []
---
Write the fix specification to a file: the recorded diagnosis, the before-fix reproduction, the fix to make, and what must remain true. Dispatch `bottega run start issue-worker --key {{key}} --file <specification file>`.

This step is done when the change is committed on the task branch, built by a run or directly. A run you did dispatch must still finish and be scored. For a direct commit, pass `--arg branch=<branch> --arg worktree=<path>` on `bottega workflow next`.
