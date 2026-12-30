---
title: Summarize the signal queue
stage: plan
lifecycle: plan
step: signoff
floor:
  - ruling
outcomes:
  - decided
  - nothing-to-decide
outcomeFloors:
  nothing-to-decide:
    - noted
operatorRuling: true
jobs: []
autonomy: ask
needs: []
---
Read the sort and work artifacts with `bottega workflow text show` using the attachment references in the preceding closing notes, which `bottega workflow cursors --json` lists under `closed`. Tell the user what was fixed, what was dismissed and why, and what was left open and why. Include cohorts left to live work and the pointers to that work.

Present one decision for each remaining hard or decision cohort. For a hard cohort, ask the choices `select` puts to the user. For a cohort that needs a decision, ask which behaviour is right, with the options and what each changes. Record that answer on the cohort's task. Send the hard cohorts the user selects, and the cohorts whose decision calls for a change, into `plan-task` mode `fix` with their signals, record pointers and the user's answer. Send a cohort whose decision calls for no change to `fix-defect` mode `dismiss` as a false alarm with the ruling as its evidence. Do not work an undecided cohort.

Close with `--outcome decided` when the user's answers are recorded with `--from-operator`. When there is nothing left to decide, do not ask a question. Close with `--outcome nothing-to-decide` and a `--note` carrying the summary and why no decision is needed.
