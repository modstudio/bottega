---
title: Find contradictory canon rules
stage: plan
lifecycle: plan
step: research
floor:
  - recorded-artifact
jobs: [canon-lookup]
autonomy: auto
needs: []
---
Read the scope, target commit and lint result with `bottega workflow text show` using the attachment reference in the `canon-gather` closing note, which `bottega workflow cursors --json` lists under `closed`. Read every file at that commit. Find pairs of rules that an agent cannot both follow or that give different answers to the same question. Quote both rules with `file:line` and name a concrete action on which they disagree. Use `bottega run start` with `canon-lookup` for a bounded candidate search when delegation helps.

Exclude explicit exceptions and anything lint already decides. File no candidates as notes and change no files. This step is done when the candidate pairs and their conflicting actions, or the absence of candidates, are recorded through `bottega workflow attach` as the step artifact. Cite its returned reference in the closing note.
