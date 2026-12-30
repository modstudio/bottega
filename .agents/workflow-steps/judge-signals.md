---
title: Judge signal accuracy
stage: plan
lifecycle: plan
step: research
floor:
  - recorded-artifact
jobs: []
autonomy: auto
needs: []
---
Read the collection artifact with `bottega workflow text show` using the attachment reference in the preceding closing note, which `bottega workflow cursors --json` lists under `closed`. Give every collected signal exactly one verdict, including signals closed inside the window. The verdicts are accurate, false alarm, too thin, wrongly grouped, wrong threshold, and fixed but still firing. Record the evidence for each verdict beside its source and identifier and carry forward the collection limits. Report unread sources and unread closed signals as not judged, never under a verdict. A verdict judges the signal; it dismisses nothing.

State each proposed change and its evidence. For a proposed threshold or grouping change, name the signals in the window it would have hidden or merged. Do not close signals or change settings or code. This step is done when the artifact contains every verdict with its evidence, counts by verdict, and the proposals. Save it with `bottega workflow attach` and cite its reference in the closing note.
