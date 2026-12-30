---
title: Take in signals
arguments:
  - name: scope
    required: false
    description: A source name or area to limit collection to.
  - name: window
    required: false
    description: "An observation window that overrides the project's post-release observation window."
modes:
  - slug: default
    title: Intake
    default: true
    steps:
      - collect
      - cohort
      - record
      - select
  - slug: drain
    title: Drain the signal queue
    steps:
      - collect
      - cohort
      - record
      - sort-queue
      - work-queue
      - summarize-queue
  - slug: calibrate
    title: Judge signal accuracy
    steps:
      - collect
      - judge-signals
      - rule-signals
---
Default mode turns a project's signals into selected cohorts for planning. Calibrate mode judges the signals and asks the user to rule on proposed changes. Default and calibrate touch no code. Drain mode ships easy fixes and dismisses reports through `fix-defect`, then presents the remaining work for the user to decide.
