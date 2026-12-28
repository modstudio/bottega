---
title: Check used screens are flagged
stage: review
lifecycle: review
step: lenses
floor:
  - recorded-artifact
jobs: [understand]
dispatch: required
autonomy: auto
needs:
  - screen-users
projectDefault: "off"
---
Dispatch a fresh agent that did not build the change (`bottega workflow dispatch understand`, with MCP access). It finds every screen the diff adds or visibly changes, including through shared components. For each screen, look up its heavy users with `{{screen-users.tool}}` on the `{{screen-users.server}}` MCP server. Check that each used screen's change is behind a feature flag that carries how-to-test text.

A missing flag or missing how-to-test text stops the ship: fix it, or bring it to the requester when a flag cannot hide the change. Report an unavailable lookup; never interpret it as no users.

Record the screens, users, flag and verdict. When the diff touches no screen or a screen has no heavy user, record that.
