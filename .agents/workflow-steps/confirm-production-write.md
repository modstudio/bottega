---
title: Confirm every production write
stage: implement
lifecycle: implement
floor:
  - ruling
operatorRuling: true
jobs: []
autonomy: ask
needs: []
---
List every proposed write separately, including its target, exact effect, reversibility, and why it is needed. Every production write requires an explicit ruling from the user; record that answer as the user's ruling.

The confirmation covers only the listed writes. Revise the list and obtain a new confirmation before performing any write whose target or effect changes. This step is done when every write proposed for `act` has been confirmed by the user.
