---
title: Resolve the source signal
stage: ship
lifecycle: release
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
Read `{{key}}` with `{{tracker.actions.get}}` for the source and identifier of each signal it covers; a cohort covers every member recorded for it. Read this project's `settings.signals.sources` with `bottega project list --json`. When the task came from no declared source, record that in the artifact and close with `not-applicable`.

Decide each signal on its own evidence. When a signal still fires on the released fix or its source has no `resolve` action, leave it open. Record which condition applies and what is needed. Close with `left-open` when any signal stays open, naming those that were resolved.

For every other signal establish the basis for closure: observed quiet over the window, a direct test against the released code, an accepted user ruling, or the recorded dismissal reason. Use the source's `resolve` action on its identifier alone and read it back with `get` when declared. Never delete a signal or resolve one that still fires on the released fix. Close with `resolved` only when every signal is closed and the artifact records each one's source, identifier, closure and basis.
