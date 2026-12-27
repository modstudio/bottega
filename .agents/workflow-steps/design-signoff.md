---
title: The user signs off the design
stage: plan
lifecycle: plan
step: signoff
floor:
  - ruling
outcomes:
  - approved
  - revise
reenter:
  to: design
  outcome: revise
operatorRuling: true
jobs: []
autonomy: ask
needs: []
---
Present the complete design, its database-change list, and its significant-name list to the user. On the feature path this step runs when `design` closed with `schema-or-names`. On a fix path it runs whenever `design` ran, so the user also confirms a design that found nothing to add after research or diagnosis expected a surface. It cannot be closed by an agent ruling: record the user's answer with `bottega workflow rule --from-operator`.

Close with `approved` when the user approves the design. Close with `revise` when the user rejects the design or requests a rename; that outcome returns to `design` so its design and lists can be revised and presented for signoff again.
