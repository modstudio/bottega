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
Read `{{key}}` with `{{tracker.actions.get}}` for the signal's source and identifier. Read this project's `settings.signals.sources` with `bottega project list --json`. When the task came from no declared source, record that in the artifact and close with `not-applicable`.

When the signal still fires on the released fix or its source has no `resolve` action, leave it open. Record which condition applies and what is needed, then close with `left-open`.

Otherwise establish the basis for closure: observed quiet over the window, a direct test against the released code, an accepted user ruling, or the recorded dismissal reason. Use the source's `resolve` action on that identifier alone and read it back with `get` when declared. Never delete the signal or resolve it while it still fires on the released fix. Close with `resolved` only when the artifact records the source, identifier, closure and its basis.
