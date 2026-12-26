---
title: Choose the solution
stage: plan
lifecycle: plan
step: design
floor:
  - recorded-artifact
outcomes:
  - schema-or-names
  - neither
sections:
  - Conformance
  - Database changes
  - New significant names
jobs: []
autonomy: ask
needs: []
---
Begin only after the requirements are locked and the existing system has been researched. Develop at least two genuinely different approaches wherever the solution space allows it. For each, explain how it fits the existing system, its complexity, coupling, migration and compatibility risks, what it forecloses, and how it can be rolled back. Do not present cosmetic variations as separate choices.

For each new piece of state, decide where it lives and how long each copy is kept, and record its state class wherever the project's canon requires a declaration.

On a fix path this step runs when research or diagnosis found a table or significant name to add, or after `recurrence` closed with `original-fix-wrong`. In the recurrence case, rethink the fix that did not hold in full. A fix whose recurrence closed with `new-symptom` and whose research found no table or significant name skips this step.

Recommend one approach and explain why it best satisfies the locked requirements and project canon. Where the user rules, every material design fork goes to the user. Where the agent rules, a fork that changes what the user sees, or product direction, still goes to the user; the agent rules every other fork and records the ruling.

Under **Database changes**, list every database change in the chosen design, including schemas, tables, columns, keys, and migrations, or write `none`. Under **New significant names**, list every new significant name, including public APIs, CLI verbs and flags, attributes, properties, messages, events, tables, and packages, or write `none`. Internal identifiers are not significant names. For each listed entry, name the existing mechanism it does not extend and explain why. Close with `schema-or-names` when either list contains an entry and with `neither` only when both lists say `none`.

Include a **Conformance** section that states how the chosen approach conforms to the project's architecture rules and current best practice for its stack. Cite each applicable architecture rule or stack source and name the check that proves conformance.

Save the design to a file and run `bottega workflow attach --cursor <cursor> --file <path>`. Close this step with the printed `attached-text:<id>` reference. The attached text must carry the **Conformance**, **Database changes**, and **New significant names** headings.

This step is done only when an approach is chosen, every material design fork has a recorded ruling, and both lists are complete. Record the chosen direction and rejected alternatives for the task text when they remain useful to implementation.
