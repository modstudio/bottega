---
title: Plan a task
arguments:
  - name: key
    required: false
    description: The key of a task that already exists.
modes:
  - slug: feature
    title: Plan a feature
    entry: Does the work add or change user-visible behavior?
    steps:
      - dedupe
      - refresh
      - discover
      - suggest-collaborators
      - research
      - prior-art
      - design
      - step: design-signoff
        when:
          step: design
          outcome:
            - schema-or-names
      - decompose
      - signoff
      - write
      - start
  - slug: fix
    title: Plan a fix
    entry: Does the work correct behavior that can be reproduced?
    steps:
      - dedupe
      - refresh
      - reproduce
      - research
      - suggest-collaborators
      - recurrence
      - step: prior-art
        when:
          - step: recurrence
            outcome:
              - original-fix-wrong
          - step: research
            outcome:
              - schema-or-names
      - step: design
        when:
          - step: recurrence
            outcome:
              - original-fix-wrong
          - step: research
            outcome:
              - schema-or-names
      - step: design-signoff
        when:
          - step: recurrence
            outcome:
              - original-fix-wrong
          - step: research
            outcome:
              - schema-or-names
      - decompose
      - signoff
      - write
      - start
  - slug: requirements
    title: Record requirements
    entry: Should this request be clarified and recorded without technical design?
    steps:
      - dedupe
      - discover
      - suggest-collaborators
      - write
---
Turn an intention into an approved, evidence-based task that another worker can pick up cold. Choose `feature` for new or changed behavior, `fix` for reproducible incorrect behavior, or `requirements` to record settled requirements without technical design. Whether the task already exists is carried separately by the optional key argument.
