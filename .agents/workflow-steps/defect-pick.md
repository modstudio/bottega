---
title: Pick one defect
stage: plan
lifecycle: plan
step: requirements
floor:
  - recorded-artifact
jobs: []
autonomy: auto
needs:
  - tracker
---
A run fixes exactly one item. Work through the sources in order, moving to the next only when the current one yields nothing fixable:

1. Open tasks from `{{tracker.actions.search}}` that report broken behavior: exclude every task in the tracker's done state (`{{tracker.states.done}}`) or active state (`{{tracker.states.active}}`), and dropped or cancelled tasks. An active task is already claimed and therefore invisible to other pickers. Use the search action's own status filter when it has one, rather than reading the whole board. Skip a task with a live orchestrator run or an unanswered question (`bottega question inbox`). Prefer the oldest.
2. Current conditions from `bottega machine monitor` for this project that need a code change. Residue that monitor or `bottega machine reclaim` releases is not a defect.
3. Recent failed runs from `bottega run list` whose failure is attributed to the orchestrator or the harness rather than to the agent.
4. Actionable notes from `bottega note list --project <project> --actionable`; when it ends with a "showing N of M notes" line, rerun it with `--limit <M>` to see them all. Promotion is a person's act: record the chosen note, ask the user to run `bottega note promote <id> --title "<the point>"`, and stop until they have.

<!-- legacy -->
An item from source 2 or 3 is filed first with `{{tracker.actions.create}}`. Move the chosen task to the active state named by `facts.tracker.states.active` with the status action named by `facts.tracker.actions.status`, substituting the chosen key. Do this before recording the chosen item, its task key and one line on why each earlier source yielded nothing, on the chosen task with the comment action named by `facts.tracker.actions.comment`, substituting the chosen key. Then close this step with `bottega workflow next`, which finishes the auto run, and only then compose `fix-defect` in mode `single` with that key and continue there.
<!-- end -->

When every source is empty, report that nothing needs fixing and finish.

This step is done when the chosen key and the per-source record exist, or when an empty result across all four sources has been reported.
