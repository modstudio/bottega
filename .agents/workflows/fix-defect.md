---
title: Fix a defect
defaultPreset: autonomous
arguments:
  - name: key
    required: false
    description: The filed task key.
  - name: branch
    required: false
    rebind: true
    description: "The branch carrying the fix, known once implement-fix has created its worktree; needed from run-gate on."
  - name: worktree
    required: false
    rebind: true
    description: "The fix branch's worktree path, known once implement-fix has created it; needed from run-gate on."
  - name: signal
    required: false
    description: The production signal source or query from which a cohort is drawn.
  - name: window
    required: false
    description: "An observation window that overrides the project's registered release window."
modes:
  - slug: auto
    title: Triage and fix the most pressing defect
    entry: Should I triage what is open and fix the single most pressing defect?
    steps:
      - refresh
      - defect-pick
  - slug: single
    title: Fix one reported defect
    entry: Which filed task key should be fixed?
    requires:
      - key
    steps:
      - refresh
      - diagnose
      - step: design
        when:
          step: diagnose
          outcome:
            - schema-or-names
      - step: design-signoff
        when:
          step: diagnose
          outcome:
            - schema-or-names
      - measure-class
      - reproduce
      - implement-fix
      - verify
      - blast-radius
      - sequence: review
      - sequence: sync
      - run-gate
      - sequence: land
      - finish-ship-cleanup
      - promote-release
      - resolve-signal
      - close-task
  - slug: cohort
    title: Fix a root-cause cohort
    entry: "Which production signal should be grouped by root cause, and under which task key?"
    requires:
      - key
      - signal
    steps:
      - refresh
      - cohort-group
      - diagnose
      - step: design
        when:
          step: diagnose
          outcome:
            - schema-or-names
      - step: design-signoff
        when:
          step: diagnose
          outcome:
            - schema-or-names
      - measure-class
      - reproduce
      - implement-fix
      - verify
      - blast-radius
      - sequence: review
      - sequence: sync
      - run-gate
      - sequence: land
      - finish-ship-cleanup
      - promote-release
      - observe-release
      - resolve-signal
      - close-task
  - slug: dismiss
    title: Dismiss a report with no defect to fix
    entry: Which filed task has evidence that no fix is needed?
    requires:
      - key
    steps:
      - resolve-signal
      - close-dismissed
---
Auto mode triages what is open and fixes the single most pressing defect. Single and cohort modes reproduce the reported failure, establish and implement its cause, verify the original condition, review the blast radius, pass the project gate, and ship the fix. Before merge, both modes prove the failure existed, the diagnosed fix removes it, and review findings and the project gate are resolved. Cohort mode additionally groups a required production signal by root cause before the fix and observes that signal for recurrence after promotion.

Dismiss mode handles reports that are already fixed, transient, not reproducible in the environment that failed, or false alarms. It records the reason and evidence, resolves the source signal when possible, and closes the task without a pull request.
