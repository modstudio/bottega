---
title: Diagnose
stage: plan
lifecycle: plan
step: research
floor:
  - recorded-artifact
outcomes:
  - schema-or-names
  - neither
  - no-defect
jobs: [diagnose]
autonomy: auto
needs:
  - tracker
---
Dispatch `bottega run start diagnose --key {{key}} "Diagnose {{key}}: read it with {{tracker.actions.get}}, establish its cause with file:line evidence, and change nothing."` and establish the cause before editing.

Compare the investigation evidence with the task text. Write the findings as the task's research document with `{{tracker.actions.document}}` (when that action is `bottega task doc put`, pass `--role research --body-file <path>` and no title; otherwise title it `Research`) only when the investigation produced evidence beyond what the task already records. When it added no evidence beyond the task text, record that no Findings document was needed.

<!-- legacy -->
In `fix-defect`, when the diagnosis establishes that no fix is needed, record the diagnosis and its evidence on the task and name the dismissal reason: already fixed, transient, not reproducible in the environment that failed, or false alarm. Failure to find the cause leaves the defect open. Save the diagnosis and reason to a file and run `bottega workflow attach --cursor <cursor> --project {{project}} --file <path>`. Pass the printed reference to `bottega workflow handoff fix-defect --mode dismiss --cursor <cursor> --project {{project}} --arg key={{key}} --reason "<reason>" --artifact <reference>` instead of closing this step.
<!-- end -->

State whether the diagnosed fix adds a table or significant name. A significant name means what the design step lists under New significant names: public APIs, CLI verbs and flags, attributes, properties, messages, events, tables, and packages; internal identifiers are not significant names. This step is done when the diagnosis and the conditional Findings-document disposition are recorded. Close with `schema-or-names` when the fix adds either, and with `neither` when it adds neither.

<!-- flow -->
When the evidence establishes that no defect needs fixing, record the diagnosis and reason on the task and close with `no-defect`; when the cause is still unknown, keep the task open.
<!-- end -->
