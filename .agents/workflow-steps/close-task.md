---
title: Close the task
stage: ship
lifecycle: close
floor:
  - "{{shipTo.closeFloor}}"
outcomes:
  - done
  - partial
  - recorded
outcomeFloors:
  recorded:
    - recorded-artifact
  partial:
    - task-open-with-notes
expectedStatus: "{{shipTo.closeState}}"
requirePullRequest: true
operatorRuling: true
jobs: []
autonomy: auto
needs:
  - release
  - tracker
  - ship-to
---
When acceptance criteria still need another pull request, leave the task open. In a flow, run `bottega workflow back <step> --reason "<what remains>"` to open the next round.

<!-- merged -->
This run's close action is `{{shipTo.closeAction}}`.

When it is `done` or `review`, move `{{key}}` in the {{tracker.kind}} tracker through {{tracker.protocol}} to `{{shipTo.closeState}}` with `{{tracker.actions.status}}`. That is the tracker's done state when no release rung remains unreached. Otherwise it is the review state while rungs remain ({{shipTo.remainingText}}): a task that stops short of production is finished by the user. Record the pull request link on the task through the tracker named in `facts`, as a comment where the tracker has one and otherwise in the task's description, then read the task back with `{{tracker.actions.get}}`. The step is done only when the read-back shows `{{key}}` in `{{shipTo.closeState}}` and the task's pull request has merged.

When it is `ask`, either release rungs remain ({{shipTo.remainingText}}) and this tracker has no review state, or this run's ship-to level leaves the pull request open. Leave `{{key}}` in its current state. Record the pull request link on the task, then ask the user how to finish it with `bottega workflow await`, and stop. When the user has answered, do what the answer says and close this step on that ruling. Only the user's answer closes it on this path.

Pass `--outcome done` on the done, review and ask paths above.

Pass `--outcome partial` when the pull request has merged but notes attached to `{{key}}` remain open work. Leave `{{key}}` in its current open, active or review state. Record the pull request link on the task. Close this step with `--task {{key}}` and one `--artifact note:<record-id>` or `--artifact note:<project>#<number>` for every open note attached to the task.
<!-- end -->

<!-- unmerged -->
Close with `done` after moving the task to `{{tracker.states.done}}` with `{{tracker.actions.status}}` and reading it back with `{{tracker.actions.get}}`, or close with `recorded` on the written artifact and leave the task in its current state.
<!-- end -->
