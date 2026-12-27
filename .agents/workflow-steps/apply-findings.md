---
title: Apply accepted findings
stage: review
lifecycle: review
step: apply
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
dispatchWaivedBy: [no-accepted-findings]
autonomy: ask
needs: []
---
Run this step only when triage accepted or modified at least one finding. The step is done once no accepted or modified finding stands against the change the branch holds. Any route that changes the reviewed change resolves its findings: a continuation, a resumed harness worker or an architect commit. A rebase or an empty commit does not. A finding from a review that recorded no change measurement is cleared by no commit and must be amended to skipped. A finding triage defers is amended with `bottega review amend <review-id> <finding> skipped --reason <why>`. When nothing stands, no dispatch is required. A run you did dispatch must still finish and be scored, and finishing alone does not close the step while a finding stands.

The implementing run's branch is the shipping branch and is not renamed. Commit any architect changes to it. To continue the worker, run `bottega run continue --findings --cursor <this cursor's number> <implementing-run-id> <message>` while the clean architect tree remains on the branch; `--cursor` binds the turn to this step and lets it use that tree even when the chain was started under another cursor. `--findings` renders the accepted and modified findings ahead of the message, so the message carries only the rulings on how to apply them. The continuation resumes from the branch's current tip. If a refusal remedy requires removing and reopening the architect tree, pass the path printed by `bottega tree open` as `--arg worktree=<path>` on the next `bottega workflow next`, or through MCP as `next_workflow_step`'s `args.worktree`. The exit of `bottega run continue` proves only that the continuation was dispatched, so close after the run finishes, and dispatch a failed one again. A later review round's findings are triaged at `triage-findings` and applied the same way; move on to `record-review` only when `bottega review tier` lists no lens owed.

Close with `--outcome applied`. When you applied the findings inline, you may instead record the read of the committed tip with `bottega review read --cwd <tree> --sha <tip> --note <text>` and close with `--outcome architect-fix --artifact review-read:<UUID>`. Re-run lenses only when the review-tier canon requires it: for tier three, when a tier-three path was touched, re-run only the touched lenses. When no finding was accepted or modified, record that the step was not needed, make no change, and close with `--outcome applied`.
