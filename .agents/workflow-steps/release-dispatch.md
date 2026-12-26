---
title: Dispatch the release writing probe
stage: implement
lifecycle: implement
floor:
  - command-exit
jobs: [implement]
dispatch: required
autonomy: auto
needs: []
---
Start the release's writing probe with `bottega workflow dispatch implement --cursor <cursor> "Make the release smoke fixture commit."`. Close this step with `--run <run>` only after the run finishes successfully.
