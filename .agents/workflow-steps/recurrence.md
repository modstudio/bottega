---
title: Rule on recurrence
stage: plan
lifecycle: plan
step: research
floor:
  - recorded-artifact
outcomes:
  - new-symptom
  - original-fix-wrong
jobs: []
autonomy: auto
needs: []
---
Find every prior task, pull request, fix document, and commit that addressed this mechanism, and read what each fix did. Determine whether the present report is a new symptom or evidence that the original fix was wrong. A second patch aimed at one mechanism is the signal to step back and make this determination before designing another fix.

Do not use this step to establish whether relevant history exists; `dedupe` does that. Read the history that step found and rule on what it means. Record every prior fix read, and close this step with exactly one outcome: `new-symptom` or `original-fix-wrong`. When no prior fix was found, record that fact and close with `new-symptom`. On the plan-task fix path, research closing `schema-or-names` or this step closing `original-fix-wrong` sends the plan through `prior-art`, `design`, and `design-signoff`. A `new-symptom` goes straight to `decompose` only when research did not find a table or significant name.

Escalate under the ordinary rule when the determination turns on a true design decision. Recurrence count alone never requires escalation.
