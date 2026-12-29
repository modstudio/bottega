---
title: Verify an installed release
arguments:
  - name: key
    required: true
    description: The release smoke task key.
modes:
  - slug: default
    title: Verify release
    default: true
    steps:
      - release-provision
      - release-dispatch
      - release-verify
      - release-close
---
Prove that a freshly installed release can register a repository and create a task. Use `workflow exec` to start a writing run with `run start` in a project that has a hosted record, and close the writing step with that exec. Verify that the shared ref guard is outside the writing worktree and that the run's commit survives.
