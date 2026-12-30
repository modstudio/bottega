---
title: Rule on proposed signal changes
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
Read the verdict artifact with `bottega workflow text show` using the attachment reference in the preceding closing note, which `bottega workflow cursors --json` lists under `closed`. Present the verdict counts, coverage limits, and each proposed change with its evidence to the user. Ask the user to rule on each proposal. When there are no proposals, present the counts and record the user's ruling on closing calibration.

Send accepted changes into `plan-task` with their evidence and the user's decision. Do not close signals or change settings or code here. This step is done when the ruling recorded with `--from-operator` carries the verdict counts, proposals, and each disposition. Keep that record in the ruling because the attachments are deleted when this keyless workflow finishes.
