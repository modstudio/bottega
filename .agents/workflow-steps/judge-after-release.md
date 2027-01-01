---
title: Judge acceptance criteria after release
stage: ship
lifecycle: release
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
  - release
  - tracker
  - workflow-text
---
Read the acceptance table first. When `facts.tracker.protocol` is `hub`, it is the task's acceptance document, listed as `[acceptance]`; a table written before that type existed is in the document titled `{{key}} Acceptance`. For every other tracker it is in `facts.workflowText`: take the body of the last entry whose `stepSlug` is `acceptance` or a `judge-after-` step. Read the `promote-release` execution too. Judge each still-owed `[after: rung <name>]` criterion whose named rung that execution proved live. Also judge any still-owed criterion whose observation point has already passed. Judge no criterion whose point has not arrived. An owed `[after: rung <name>]` criterion whose rung is not in `facts.shipTo.reach` can never be proved by this run, so mark it not met; its remedy is to rerun at a ship-to level and depth that reach the rung, or to record a ruling with `--from-operator` that accepts it unverified. When an owed criterion's observation point has passed and no later judging step remains, mark it not met rather than leaving it owed. When no criterion is due here, write and attach nothing: close with `--outcome none-due` and a `--note` naming why nothing is due.

For each criterion judged here, cite the `promote-release` execution for its named rung and run its named command or probe through `bottega workflow exec` from the registered main checkout. A check that does not pass makes its criterion not met. Append the verdict and both pieces of evidence for every criterion judged here to the acceptance table. Where the updated table is recorded follows `facts.tracker.protocol`, and that record is this step's artifact. When it is `hub`, write the whole updated table with `{{tracker.actions.document}} --role acceptance --body-file <path>` and no title, adding `--version <token>`, which its refusal prints, when the task already has an acceptance document; its reference is the `{{key}}/<n>` that write prints. For every other tracker, save the updated table to a file and run `bottega workflow attach --cursor <cursor> --file <path>`; its reference is the printed `attached-text:<id>`.

When every criterion due here is met, close this step with `--outcome judged` and `--artifact <that reference>`.

<!-- legacy -->
When any criterion is not met, do not proceed to task closing. Close this workflow only by running `bottega workflow handoff fix-defect --mode single --cursor <cursor> --project {{project}} --artifact <that reference> --reason "post-release acceptance criterion was not met" --arg key={{key}}` and continue the same key in the successor workflow.
<!-- end -->

<!-- flow -->
When a criterion is unmet, keep the acceptance evidence and run `bottega workflow back <step> --reason "<unmet criterion>"` to reopen the step that can correct the failure.
<!-- end -->
