---
title: Close the release writing probe
stage: ship
lifecycle: close
floor:
  - recorded-artifact
jobs: []
autonomy: auto
needs: []
---
Close the release verification after provisioning, dispatch, and verification have completed. Read the smoke task back, record a closing comment on it during this step with `bottega task comment {{key}} "<note>"`, then close this step with `--artifact task:{{key}}#comment:<id>`, where `<id>` is the comment id printed or listed after posting.
