---
title: Write the task
stage: plan
lifecycle: plan
step: signoff
floor:
  - recorded-artifact
outcomes:
  - written
  - recorded
jobs: []
autonomy: auto
needs:
  - tracker
  - workflow-text
---
After the plan is approved, carry every entry from `facts.workflowText` into the plan, then create or update the task in this project's {{tracker.kind}} tracker through {{tracker.protocol}} with `{{tracker.actions.create}}` or `{{tracker.actions.update}}`. The task description carries only the outcome and verifiable acceptance criteria; an epic's may also carry a short `## Status / where we are` section, with the detail in the hand-off (resume) document. Write the approved plan as the one plan document on `{{key}}` with `{{tracker.actions.document}}`: when that action is `bottega task doc put`, pass `--role plan --body-file <path>` and no title; otherwise title it `{{key}} Plan`. It holds relevant current-state context, explicit boundaries, dependencies, the work breakdown, and the approved decisions that constrain implementation, written so a worker can pick it up cold. When the plan calls for child tasks, create them with `parent_key = {{key}}`. A step closed on a run contributed no text to `facts.workflowText`; read that run's result and carry its conclusion into the plan document. Preserve the key returned by the tracker rather than guessing it. Task creation does not acknowledge attachment references.

Before writing the title, description, document or comment, read the task writing guide, which `bottega task new --help` prints; it holds for every tracker.

Record a comment on `{{key}}` during this step naming what was written, with `{{tracker.actions.comment}}`. When that action is `bottega workflow attach`, save the comment text to a file, run `bottega workflow attach --cursor <cursor> --file <path>`, and close this step with the printed `attached-text:<id>` reference. Otherwise close this step with `--artifact task:{{key}}#comment:<id>` for the posted comment, where `<id>` is the comment id printed or listed after posting.

An update replaces a description the task already has; the hub tracker requires `--force` for it. First carry anything the old description holds beyond the outcome, the acceptance criteria and an epic's status section, such as a promoted note's text and its sightings, into the plan document.

Keep one plan document per task. When `{{key}}` already has one, revise it rather than adding a second: with `bottega task doc put`, run it again with `--version <token>`, which its refusal prints; otherwise use `{{tracker.actions.document-update}}` with the plan document reference that the `{{tracker.actions.get}}` read-back lists. Workflow step texts stay in the workflow record and are never copied onto the task; the plan document is the authored synthesis.

This step is done when the tracker returns the created or updated task, a read-back with `{{tracker.actions.get}}` confirms its key and a description holding only the outcome, acceptance criteria and, on an epic, the status section, and reading the plan document with `{{tracker.actions.document-read}}` using the plan document reference that the `{{tracker.actions.get}}` read-back lists confirms its body matches the approved plan.

<!-- flow -->
Close with `written` when the approved work will proceed, or `recorded` when the task is written and will wait for another time.
<!-- end -->
