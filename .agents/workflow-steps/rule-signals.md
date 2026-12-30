---
title: Rule on proposed signal changes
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
Read the verdict artifact with `bottega workflow text show` using the attachment reference in the preceding closing note, which `bottega workflow cursors --json` lists under `closed`. Present the verdict counts, coverage limits, and each proposed change with its evidence to the user. Ask the user to rule on each proposal.

Send accepted changes into `plan-task` with their evidence and the user's decision. Do not close signals or change settings or code here. Close with `--outcome decided` when the ruling recorded with `--from-operator` carries the verdict counts, proposals, and each disposition. When there are no proposals, do not ask a question: tell the user the counts and coverage limits and close with `--outcome nothing-to-decide` and a `--note` carrying them. The ruling or the note is the lasting record, because the attachments are deleted when this keyless workflow finishes.
