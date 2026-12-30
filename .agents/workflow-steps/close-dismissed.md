---
title: Close the dismissed task
stage: ship
lifecycle: close
floor:
  - tracker-transition
expectedStatus: "{{tracker.states.done}}"
jobs: []
autonomy: auto
needs:
  - tracker
---
Read `{{key}}` with `{{tracker.actions.get}}` and confirm the recorded diagnosis supports dismissal. The reason is already fixed, transient, not reproducible in the environment that failed, or false alarm. Failure to find the cause leaves the defect open. Use this step only for dismissal. If a fix was built for this task, finish through the workflow that ships the fix.

Record the dismissal reason and its evidence on the task with `{{tracker.actions.comment}}`. When that action is `bottega workflow attach`, add the evidence to the task description with `{{tracker.actions.update}}` instead. Move the task to `{{tracker.states.done}}` with `{{tracker.actions.status}}` and read it back with `{{tracker.actions.get}}`. Close with `--task {{key}}` when the task records the reason and evidence and reads back in the done state. This step needs no pull request.
