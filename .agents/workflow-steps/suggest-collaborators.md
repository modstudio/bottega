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
Identify every screen the planned work adds or changes. For each screen, ask `{{screen-users.tool}}` on the `{{screen-users.server}}` MCP server who uses it heavily. Leave the requester out of the people found. When the lookup finds a heavy user, suggest to the requester that the person be involved in planning, naming the person, the screen, and the usage evidence. Separately name any flag approver who uses an affected screen, identified by `is_flag_approver` when the lookup returns it. Involvement here is in planning, not only in release.

When a used screen changes, recommend a flag or a discussion first, with a reason. If a flag is enough, plan it, naming the screens and the how-to-test text. Recommend discussing first with those users and flag approvers when a flag cannot hide the change, it changes how people work, their needs are guessed or only they can settle a choice, or it writes data that people without the flag also see. What is built is still flagged.

The requester decides. Record the screens checked, the people suggested, the recommendation and the requester's decision when given, including why when they decline. This step never blocks and contacts nobody without the requester's say-so. When the lookup finds nobody, record that there were no suggestions. When the work touches no screen, record that instead. Report an unavailable tool; never interpret unavailability as no heavy users.
