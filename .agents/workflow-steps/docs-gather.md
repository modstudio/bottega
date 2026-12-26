---
title: Gather the change and its documentation
stage: docs
lifecycle: review
step: record
floor:
  - noted
jobs: []
autonomy: auto
needs:
  - tracker
  - docs
---
In `{{worktree}}`, establish exactly what changed for `{{key}}`: inspect the branch and commit history, the complete diff from its merge base, and every staged or unstaged change. When the optional scope argument is present in the composition, limit the sweep to that path or area without treating it as permission to ignore dependencies the scoped change alters.

Read the task and every linked task document through the tracker named in `facts`. Through the docs adapter named in `facts`, search for and read the project canon, decision records, and knowledge-base entries that describe the changed behavior, interfaces, patterns, or operating rules. Read relevant global, stack, and project documents named by the composition as well. Do not edit a hydrated canon file; it is a mirror, not the write authority.

When document search is unreachable, list the store's documents and match their titles and body text instead. State in the closing note that the fallback searched text rather than meaning, and report the unreachable search rather than treating it as no match.

Name in the closing note the comparison base and head, the changed behavior, the task documents, canon and knowledge-base entries read, and any search that returned no match or source that could not be read. Write no comment, task document or attachment only as evidence. This step is done only when what was read is sufficient to compare the implemented change with every document that claims to describe it.
