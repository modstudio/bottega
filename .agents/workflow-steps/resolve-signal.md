---
title: Resolve the source signal
stage: ship
lifecycle: close
floor:
  - recorded-artifact
outcomes:
  - resolved
  - left-open
  - not-applicable
jobs: []
autonomy: auto
needs:
  - tracker
---
Read `{{key}}` with `{{tracker.actions.get}}` for the source and identifier of each signal it covers; in cohort mode the members are those the `cohort-group` artifact records, and the `observe-release` artifact holds the evidence for each. Read this project's `settings.signals.sources` with `bottega project list --json`. When the task came from no declared source, record that in the artifact and close with `not-applicable`.

Decide each signal on its own evidence. Leave a signal open when it still fires on the released fix, when a direct test reproduced the failure or was inconclusive, when its evidence cannot be read, or when its source has no `resolve` action. Record which condition applies and what is needed. Close with `left-open` when any signal stays open, naming those that were resolved.

For every other signal establish the basis for closure: observed quiet over the window, a direct test that passed against the released code, an accepted user ruling, or the recorded dismissal reason. Use the source's `resolve` action on its identifier alone and read it back with `get` when declared. Never delete a signal or resolve one that still fires on the released fix. Close with `resolved` only when every signal is closed and the artifact records each one's source, identifier, closure and basis.
