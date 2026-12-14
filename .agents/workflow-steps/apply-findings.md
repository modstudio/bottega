---
title: Apply accepted findings
stage: review
floor:
  - command-exit
  - recorded-artifact
  - review-owed
outcomes:
  - applied
  - architect-fix
outcomeFloors:
  architect-fix:
    - recorded-artifact
jobs: [implement]
dispatch: required
dispatchWaivedBy: [no-accepted-findings, architect-fix]
autonomy: ask
needs: []
---
Run this step only when triage accepted or modified at least one finding. The implementing run's branch is the shipping branch and is not renamed. Commit any architect changes to that branch. Run `bottega run continue --findings --cursor <this cursor's number> <implementing-run-id> <message>` while the clean architect tree remains on the branch; `--cursor` binds the continuation to this cursor's apply-findings step and lets the turn use that tree even when the chain was started under another cursor. `--findings` renders the round's accepted and modified findings ahead of the message, so the message carries only the rulings on how to apply them. The continuation resumes from the branch's current tip. If a refusal remedy requires removing and reopening the architect tree, pass the path printed by `bottega tree open` as `--arg worktree=<path>` on the next `bottega workflow next`, or through MCP as `next_workflow_step`'s `args.worktree`. The exit of `bottega run continue` proves only that the continuation was dispatched. Close this step with `--outcome applied` on the continuation's run once that run finishes successfully, and dispatch a failed continuation again.

A later review round's findings are triaged and applied the same way: triage them at `triage-findings`, then dispatch each continuation with `--cursor <this cursor's number>` so it binds to this apply-findings step. Move on to `record-review` only when `bottega review tier` lists no lens owed.

When the architect applies the accepted findings inline instead, commit the fix to the shipping branch, record the read of the committed tip with `bottega review read --cwd <tree> --sha <tip> --note <text>`, and close this step with `--outcome architect-fix --artifact review-read:<UUID>`. The recorded read must be at the branch tip; a close with this outcome that has neither a dispatched run nor such a read is refused. Re-run lenses only when the review-tier canon requires it: for tier three, when a tier-three path was touched, re-run only the touched lenses.

This step is done when the implementing continuation exits successfully and records the changes and checks it performed. When no finding was accepted or modified, record that the step was not needed, make no change, and close with `--outcome applied`.
