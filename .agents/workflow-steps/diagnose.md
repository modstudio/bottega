---
title: Diagnose
stage: plan
floor:
  - recorded-artifact
jobs: [diagnose]
autonomy: auto
needs:
  - tracker
---
Dispatch `bottega run start diagnose --key {{key}} "Diagnose {{key}}: read it with {{tracker.actions.get}}, establish its cause with file:line evidence, and change nothing."` and establish the cause before editing.

Compare the investigation evidence with the task text. Write a Findings document with `{{tracker.actions.document}}` only when the investigation produced evidence beyond what the task already records. When it added no evidence beyond the task text, record that no Findings document was needed.

This step is done when the diagnosis is recorded and the conditional Findings-document disposition is recorded.
