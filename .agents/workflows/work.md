---
title: Carry work through to closure
arguments:
  - name: key
    required: false
    description: The task key.
  - name: branch
    required: false
    rebind: true
    description: The branch carrying the change.
  - name: worktree
    required: false
    rebind: true
    description: "The path to the change's worktree."
  - name: depth
    required: false
    description: The last release rung to reach.
modes:
  - slug: explore
    title: Explore a question
    entry: Is there a question to investigate before taking a task?
    steps:
      - sequence: frame-question
      - close
  - slug: feature
    title: Build a feature
    entry: Does the task add or change behavior?
    steps:
      - sequence: frame-question
      - sequence: feature-research
      - step: design-signoff
        when:
          step: design
          outcome:
            - schema-or-names
      - sequence: finish-plan
      - step: write
        endsAt:
          recorded: close-task
      - step: start
        endsAt:
          no-ship: close-task
      - build
      - sequence: prepare-shipping
      - sequence: review
      - sequence: sync
        omit:
          - docs-gather
      - sequence: accept-change
      - step: judge-after-ci
        when:
          step: acceptance
          outcome:
            - owed
      - sequence: land-and-clean
      - step: judge-after-landing
        when:
          step: acceptance
          outcome:
            - owed
      - promote-release
      - step: judge-after-release
        when:
          step: acceptance
          outcome:
            - owed
      - close-task
  - slug: fix
    title: Fix a defect
    entry: Does the task address a suspected defect?
    steps:
      - sequence: frame-question
      - refresh
      - step: diagnose
        endsAt:
          no-defect: close-task
      - step: design
        when:
          step: diagnose
          outcome:
            - schema-or-names
      - step: design-signoff
        when:
          step: diagnose
          outcome:
            - schema-or-names
      - measure-class
      - reproduce
      - step: start
        endsAt:
          no-ship: close-task
      - build
      - verify
      - blast-radius
      - sequence: prepare-shipping
      - sequence: review
      - sequence: sync
        omit:
          - docs-gather
      - sequence: accept-change
      - step: judge-after-ci
        when:
          step: acceptance
          outcome:
            - owed
      - sequence: land-and-clean
      - step: judge-after-landing
        when:
          step: acceptance
          outcome:
            - owed
      - promote-release
      - step: judge-after-release
        when:
          step: acceptance
          outcome:
            - owed
      - resolve-signal
      - close-task
  - slug: epic
    title: Plan and coordinate an epic
    entry: Does the task coordinate child tasks?
    steps:
      - sequence: frame-question
      - sequence: feature-research
      - step: design-signoff
        when:
          step: design
          outcome:
            - schema-or-names
      - sequence: finish-plan
      - step: write
        endsAt:
          recorded: close-task
      - step: start
        endsAt:
          no-ship: close-task
      - close-task
  - slug: operation
    title: Perform an operation
    entry: Does the task call for confirmed writes to a system?
    steps:
      - sequence: frame-question
      - step: start
        endsAt:
          no-ship: close-task
      - confirm-write
      - step: confirm-production-write
        when:
          step: confirm-write
          outcome:
            - production
      - act
      - close-task
---
Investigate the question, take a task when the work warrants one, and follow its kind through closure.
