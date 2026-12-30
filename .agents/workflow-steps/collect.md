---
title: Gather signal
stage: plan
lifecycle: plan
step: research
floor:
  - recorded-artifact
jobs: []
autonomy: auto
needs:
  - signals
---
Collect signals and their diagnostics from every source declared in `facts.signals.sources` using that source's own `list` action. Limit collection to the optional `scope` argument when supplied. When the declared source list is empty, collect the signals the caller supplies and identify the caller as their source.

Include open signals and signals closed inside the observation window. Use the optional `window` argument when supplied. Otherwise use the project's registered post-release observation window, `settings.release.observationWindowHours` in `bottega project list --json`, when declared. With neither, collect open signals only and state that limit in the artifact. If a source's list action cannot list closed signals in the window, mark closed signals unread for that source.

Preserve raw signals. Do not group, rank, or interpret them or search the tracker for related work. This step is done when the artifact records the window or open-only limit, each signal's source and identifier, whether it is open or closed, the closing time for each closed signal, and any unread sources or unread closed signals. Save the artifact with `bottega workflow attach` and cite its reference in the closing note.
