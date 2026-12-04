---
title: Research the existing system
stage: plan
floor:
  - recorded-artifact
outcomes:
  - schema-or-names
  - neither
sections:
  - Overlap search
jobs: []
autonomy: auto
needs: []
---
Read the implementation, project canon, and relevant documents before describing the change. Identify the files, services, data, interfaces, and existing patterns the work would touch; note what can be reused and where the current system contradicts the task's assumptions. Use external research only where local sources do not settle a material technical question, and preserve the sources and conclusion when you do.

Include an **Overlap search** section. For each concept the work introduces, including state, tables, contexts, commands, tools, and entry points, record the command or query used to search for an existing mechanism, what the search found, and whether the work extends that mechanism or adds a new one. Extending an existing mechanism is the default.

Save the research summary to a file and run `bottega workflow attach --cursor <cursor> --file <path>`. Close this step with the printed `attached-text:<id>` reference. The summary names the evidence inspected, the current behavior, the reusable seams, and every remaining uncertainty that affects design. Close with `schema-or-names` when the overlap search concludes that the work adds a table or significant name, and with `neither` otherwise.
