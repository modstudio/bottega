---
title: Select work
stage: plan
lifecycle: plan
step: signoff
floor:
  - ruling
operatorRuling: true
jobs: []
autonomy: ask
needs: []
---
Present every cohort with its signal count, live-work count, and closed-fix count. The user chooses whether each cohort is worked and, for every selected cohort, whether it is one related group planned together or a set of unrelated fixes planned separately.

Do not regroup the signals or plan the work. This step is done only when every cohort is recorded as selected or not selected by a ruling recorded with `--from-operator`. Each selected cohort then enters `plan-task` with its signals and record pointers; unrelated fixes enter separately.
