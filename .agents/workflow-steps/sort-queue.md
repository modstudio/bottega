---
title: Sort the signal queue
stage: plan
lifecycle: plan
step: research
floor:
  - recorded-artifact
jobs: []
autonomy: auto
needs: []
---
Read the collection, cohort, and record artifacts with `bottega workflow text show` using the attachment references in the preceding closing notes, which `bottega workflow cursors --json` lists under `closed`. Assign each cohort to exactly one lane.

- **Easy fix** requires an established cause and a change a reviewer can judge at a glance. It adds no table or significant name, changes nothing the user has to choose, and touches no migration, permission, money, or data-deletion path. An unknown mechanism is never easy.
- **No change needed** requires one of the dismissal reasons `diagnose` names. Establish the reason here from the signal's own evidence and the released code, and record the check that shows it. Not finding a cause is not a reason.
- **Hard group** covers work whose cause needs a plan.
- **Needs a decision** covers work whose right behaviour is the user's to choose.

Flag every cohort already covered by live work and cite that work. Leave those cohorts to their existing work. Do not file or implement fixes in this step. This step is done when the artifact gives every cohort its lane, supporting evidence, and any live-work pointer. Save it with `bottega workflow attach` and cite its reference in the closing note.
