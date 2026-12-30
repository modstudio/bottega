---
title: Observe the released cohort
stage: ship
lifecycle: release
floor:
  - recorded-artifact
jobs: []
autonomy: auto
needs:
  - release
---
After promotion, read the required `signal` argument from the composition and observe that same production signal for the optional `window` argument when it is present; otherwise use the post-release observation window in `facts.release`. Do not substitute an arbitrary wait when neither supplies a window: stop and report the missing release fact.

Watch for every member of the selected root-cause cohort. Record the release and observation interval, the query or observations made, and either each recurrence with its occurrence evidence or explicit silence for the entire window. When the signal's own event rate is too low for the window to prove quiet, record that rate, why the window cannot establish quiet, and the result of a direct test that exercises the original failing condition on the released code. An unavailable signal stays inconclusive.

This step is done when a recorded artifact establishes recurrence or no recurrence across the resolved observation window, or records the direct test and its result when the rate is too low.
