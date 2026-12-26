---
title: Suggest who to involve
stage: plan
lifecycle: plan
step: requirements
floor:
  - recorded-artifact
jobs: []
autonomy: auto
needs:
  - screen-users
projectDefault: "off"
---
Identify every screen the planned work adds or changes. For each screen, ask `{{screen-users.tool}}` on the `{{screen-users.server}}` MCP server who uses it heavily. When the lookup finds a heavy user, suggest to the requester that the person be involved in planning, naming the person, the screen, and the usage evidence. The requester decides whether to involve them; contact nobody without the requester's say-so. Involvement here is in planning, not only in release.

Record the screens checked, the people suggested and the requester's decision when given. When the lookup finds nobody, record that there were no suggestions. When the work touches no screen, record that instead. Report an unavailable tool; never interpret unavailability as no heavy users.
