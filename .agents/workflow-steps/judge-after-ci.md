---
title: Judge acceptance criteria after pull request CI
stage: ship
lifecycle: pull request
floor:
  - recorded-artifact
outcomes:
  - judged
  - none-due
outcomeFloors:
  none-due:
    - noted
jobs: []
autonomy: auto
needs:
  - gate
  - tracker
  - workflow-text
---
Read the acceptance table first. When `facts.tracker.protocol` is `hub`, it is the task's acceptance document, listed as `[acceptance]`; a table written before that type existed is in the document titled `{{key}} Acceptance`. For every other tracker it is in `facts.workflowText`: take the body of the last entry whose `stepSlug` is `acceptance` or a `judge-after-` step. Judge each still-owed `[after: pr-ci]` criterion. Also judge any still-owed criterion whose observation point has already passed. Judge no criterion whose point has not arrived. When no criterion is due here, write and attach nothing: close with `--outcome none-due` and a `--note` naming why nothing is due.

Use the pull request link or a successful `bottega gate check --enabled --project {{project}} --pr <link>` execution as the point's evidence. Run each criterion's named command or probe through `bottega workflow exec --cwd {{worktree}} -- <check>`. A check that does not pass makes its criterion not met. Do not merge while any criterion judged here is not met; return the change to the implementer.

Append the verdict and exec evidence for every criterion judged here to the acceptance table. Where the updated table is recorded follows `facts.tracker.protocol`, and that record is this step's artifact. When it is `hub`, write the whole updated table with `{{tracker.actions.document}} --role acceptance --body-file <path>` and no title, adding `--version <token>`, which its refusal prints, when the task already has an acceptance document; its reference is the `{{key}}/<n>` that write prints. For every other tracker, save the updated table to a file and run `bottega workflow attach --cursor <cursor> --file <path>`; its reference is the printed `attached-text:<id>`. Close with `--outcome judged` and `--artifact <that reference>`. This step is done only when every criterion due here is met and its evidence is recorded.
