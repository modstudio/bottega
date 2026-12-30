---
title: Check canon claims against evidence
stage: plan
lifecycle: plan
step: research
floor:
  - recorded-artifact
jobs: [verify-claim]
autonomy: auto
needs: []
---
Read the scope, target commit and lint result with `bottega workflow text show` using the attachment reference in the `canon-gather` closing note, which `bottega workflow cursors --json` lists under `closed`. Read every file at that commit. Check factual statements against the project's code, configuration or read-only commands. For each candidate false claim, record its `file:line` and the exact check and result that disprove it. Use `bottega run start` with `verify-claim` when delegating a specific claim.

List claims that could not be checked as unchecked and state why. Leave anything lint already decides to lint. File no candidates as notes and change no files. This step is done when the checks, candidate false claims and unchecked claims are recorded through `bottega workflow attach` as the step artifact. Cite its returned reference in the closing note.
