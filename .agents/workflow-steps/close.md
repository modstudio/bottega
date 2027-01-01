---
title: Close the session workflow
stage: plan
lifecycle: close
floor:
  - ruling
outcomes:
  - answered
  - graduated
  - noted
  - expired
jobs: []
autonomy: auto
needs: []
---
Choose the disposition supported by the workflow's record.

- Close with `answered` when the question or work is complete and no task or note is needed.
<!-- legacy -->
- Choose `graduated` when the findings warrant planned work. Before closing, write explore's findings in your own words to a file and save them as the task's research document with `bottega task doc put <KEY> --role research --body-file <path>`; attached workflow text is not copied and does not survive this close. Then compose `plan-task` for that key. That workflow still performs its own targeted discover and research steps.
<!-- end -->

- Close with `noted` when the observation should remain visible without becoming current work. File it with `bottega note new`, then record the note returned by the command. When an earlier step already filed it, record that note and file no second one.
- `expired` is reserved to `bottega machine sweep`. An agent never chooses it.

Do not close with a disposition whose required action has not completed. Record the chosen disposition and its evidence in the ruling that closes this step.

<!-- flow -->
When the findings warrant planned work, record the task and give it to the flow with `bottega workflow task <KEY>` so work continues on the same flow.
<!-- end -->
