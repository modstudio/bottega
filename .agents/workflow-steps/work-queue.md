---
title: Work the signal queue
stage: implement
lifecycle: implement
floor:
  - recorded-artifact
jobs: []
autonomy: auto
needs:
  - tracker
---
Read the queue artifact with `bottega workflow text show` using the attachment reference in the preceding closing note, which `bottega workflow cursors --json` lists under `closed`. Work only easy fixes and cohorts needing no change. Skip cohorts that live work already covers.

For each eligible cohort, reuse its task or file it in this project's {{tracker.kind}} tracker through {{tracker.protocol}} with `{{tracker.actions.create}}`. Record each signal's source and identifier on the task. On an existing task, use the update action named by `facts.tracker.actions.update` with that task's key.

<!-- legacy -->
For a dismissal, record the reason and evidence `sort-queue` established on the task before composing `fix-defect` in mode `dismiss`, which skips `diagnose`. For an easy fix, compose `fix-defect` in mode `single`. Pass the cohort's task key and finish that workflow before starting the next cohort.
<!-- end -->

Ship and release at the project's own autonomy levels. This step grants no extra authority.

If a fix stops meeting the easy lane's test, stop work on it, record why, leave its task open, and move it to hard group or needs a decision as the evidence warrants. A failed gate, merge, or release stops the queue until resolved. Read the declared sources with `bottega project list --json` and record the signal baseline before each release. Before starting another cohort, check the declared signal sources against that baseline for a new signal from the previous release. If the release started one, stop the queue and report the release and signal.

Do not work cohorts in parallel. This step is done when its artifact records each worked cohort's task, workflow and result, all lane changes and reasons, and any queue stop with the work it left open. Save it with `bottega workflow attach` and cite its reference in the closing note.
