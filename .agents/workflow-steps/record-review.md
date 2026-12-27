---
title: Record the finished review
stage: review
lifecycle: review
step: record
floor:
  - command-exit
jobs: []
autonomy: auto
needs: []
---
A later review round's findings are triaged and applied the same way, with the continuation dispatched with `--cursor` bound to the apply-findings step. Run this step after accepted findings are applied and once `bottega review tier` lists no lens owed: run `bottega review project-record {{branch}} --cwd {{worktree}} --reason "<one line naming the lenses and what was accepted>"`. The project command records the review rounds against the branch tip as it now stands.

This step is done when the command exits zero, including when it reports that the project declares no review record.
