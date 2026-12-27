---
title: Open the pull request
stage: ship
lifecycle: pull request
floor:
  - command-exit
  - recorded-artifact
  - review-owed
commandEvidence: pull-request
jobs: []
actions: [pr-create]
autonomy: ask
needs:
  - trunk
  - before-pull-request
---
When the branch's change differs from what the completed review round read, for example after an inline fix or applied findings, and `bottega review tier` still reports that round's tier, record the read of the new tip with `bottega review read --sha <tip> --note "<what was read after the fix>"` in `{{worktree}}`; the pre-push review admission refuses the push until then. A project review record is written against the tip it was run at, so after the tip moves also rerun `bottega review project-record {{branch}} --cwd {{worktree}} --reason "<what changed since the recorded review>"` in `{{worktree}}`; it exits zero when the project declares no review record, and a project's own pre-push check may refuse the push until it runs. If `bottega review tier` now lists lenses, run them instead. Push `{{branch}}` from `{{worktree}}`.

Read the optional `beforePullRequest` entries from `facts` and list the changed paths with `git diff --name-only {{trunk}}...{{branch}}` in `{{worktree}}`. For each entry whose `whenChanged` globs match at least one changed path and which declares no secrets (an absent or empty list), run its `run` command through `bottega workflow exec --cwd {{worktree}} -- <run>`. For each matching entry with secrets, run its `run` command through `bottega workflow exec --cwd {{worktree}} -- bottega config run`, adding one `--path <secret>` for each declared secret before `-- <run>`. Proceed only when every matching command exits zero, and record each exec id as evidence. When no entry matches, record that no before-pull-request command matched the branch change.

When this cursor closed `measure-class`, rerun its recorded command from the directory inside `{{worktree}}` that matches where the measurement ran, with `bottega workflow exec --cwd <that directory> -- <command>`, using its tree-relative form when the recorded command names a checkout by absolute path; `pr create`'s refusal names that directory and form. Add `Class guard: <guard name> (before <N>, after <M>)` to the pull-request body, using the recorded measurement for N and the rerun's last stdout line for M.

Then open the pull request with `bottega workflow exec --cwd {{worktree}} -- bottega pr create --cwd {{worktree}} …`; it sets the base to `{{trunk}}` itself and refuses `--base`. Its body states what changed, why it changed, and the successful gate command and result. After opening it, run `bottega gate check --enabled --project {{project}} --pr <link>`.

This step is done only with a successful `bottega pr create` exec recorded for this step, or the pull-request link whose head is `{{branch}}` and base is `{{trunk}}`.
