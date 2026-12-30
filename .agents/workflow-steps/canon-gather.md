---
title: Gather canon in scope
stage: plan
lifecycle: plan
step: research
floor:
  - recorded-artifact
jobs: []
autonomy: auto
needs: []
---
Locate the registered project's checkout through `bottega project list`. In touched mode, use the requested branch against its merge base with the registered landing branch, or compare the review target against the named commit. Use the current branch when none is named. Record the base, target and changed canon paths, including removed rules that identify a subject to review. In full mode, start with every canon file in the project.

When the composition supplies `scope`, limit the starting set to the named path or topic. Add every rule that governs the same subjects, including applicable always-on rules, even when those rules live outside the starting paths. Read aliases through their targets. Run `bottega doc canon lint` against the checkout being reviewed and record what it already reports or why it could not run.

Change no files and leave lint findings to lint. This step is done when the scope used, canon files to review, applicable always-on files and lint result are recorded through `bottega workflow attach` as the step artifact. Cite its returned reference in the closing note.
