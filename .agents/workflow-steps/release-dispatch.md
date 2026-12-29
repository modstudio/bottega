---
title: Dispatch the release writing probe
stage: implement
lifecycle: implement
floor:
  - command-exit
jobs: []
autonomy: auto
needs: []
---
Use `bottega workflow exec -- <command>` to run the release writing probe. The command starts the probe with `run start implement --key <KEY> --agent codex` in a project that has a hosted record, waits for it, reads its result, and scores it. Close this step with `--artifact exec:<id>` after the command passes.
