---
title: Implement the diagnosed fix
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
Write the fix specification to a file: the recorded diagnosis, the before-fix reproduction, the fix to make, and what must remain true. When diagnosis closed with `schema-or-names`, the specification cites the signed-off design and the implementation builds against it. Dispatch `bottega run start implement --key {{key}} --file <specification file>`. Fix the diagnosed root cause across the whole affected cohort without broadening the task beyond that cause.

This step is done when the change is committed on the task branch, built by a run or directly. A run you did dispatch must still finish and be scored. Record the changed files, the fix applied, and the checks run. For a direct commit, pass `--arg branch=<branch> --arg worktree=<path>` on `bottega workflow next`. A new design decision or a contradiction between the diagnosis and the code stops the step for a ruling rather than being resolved inside the fix.
