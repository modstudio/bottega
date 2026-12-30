---
title: File the report
stage: plan
lifecycle: plan
step: signoff
floor:
  - recorded-artifact
jobs: []
autonomy: auto
needs:
  - tracker
  - docs
---
File one issue in the composing project's {{tracker.kind}} tracker through {{tracker.protocol}}, using the recorded restatement unchanged as the issue body. When the target project is bottega, use the orch MCP `file_issue` tool; for every other project, use `{{tracker.actions.create}}`. When the target tracker is hub, arrange the restatement under `## Objective` and `## Acceptance criteria` headings, its wording unchanged, because `task new` refuses a description without them. Preserve the key returned by the tracker rather than guessing it, and record the near-duplicate keys found earlier on the issue or in its links.

Write a Findings document only when the investigation produced evidence beyond the raw report text. Keep the issue body's evidence summary intact, and write the additional investigation evidence with `{{tracker.actions.document}}`: with `bottega task doc put`, pass `--role research` and no title; otherwise title it `Research` (role `research` where the action takes one). Write a separate requirements document with `{{tracker.actions.document}}` (`--role requirements` and no title with `bottega task doc put`; otherwise titled `Requirements`, role `requirements` where the action takes one) only when the tracker description cannot carry the restatement. A Bottega task's description then holds no `## Requirements` section: its requirements are in one place, never both.

This step is done when the created issue key and body are recorded, the body matches the restatement, every near duplicate is recorded, and each conditionally required document is linked to the issue. Then stop: planning and fixing belong to their own workflows.
