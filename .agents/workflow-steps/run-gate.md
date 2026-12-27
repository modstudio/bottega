---
title: Run the project gate
stage: ship
lifecycle: gate
floor:
  - command-exit
commandEvidence: gate
jobs: []
autonomy: auto
needs:
  - gate
  - release
---
Run `{{gate}}`, the project's registered local gate, in `{{worktree}}` in the foreground against the exact tree that will ship, then run the tests covering the change. When `facts.release.requiredChecks` names checks, the full suite belongs to CI and is confirmed at merge through those checks. When it names no checks, the registered gate is the only proof and must complete locally. Then, in `{{worktree}}`, run `bottega gate check --enabled --project {{project}}`.

This step is done only when the registered gate, the tests covering the change, and the enabled project check exit zero and the passing gate execution is recorded for the tree's current commit. `bottega gate run` takes no `--cwd`; run it in `{{worktree}}` through `bottega workflow exec --cwd {{worktree}} -- /absolute/path/to/main-checkout/bin/bottega gate run`, using the main checkout's `bottega` by absolute path. Close the step with both `--artifact exec:<exec id>` and `--gate <gate execution id>`; `bottega gate run` prints the gate execution id, and the floor refuses without it. An arbitrary command, a skipped, backgrounded, partial, or unavailable gate, or an unavailable enabled project check does not complete it.
