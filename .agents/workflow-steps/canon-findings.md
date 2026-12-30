---
title: Verify and record canon findings
stage: plan
lifecycle: plan
step: research
floor:
  - recorded-artifact
jobs: []
autonomy: auto
needs: []
---
Read the scope and both candidate lists with `bottega workflow text show` using the attachment references in the preceding closing notes, which `bottega workflow cursors --json` lists under `closed`. As the architect, repeat each check at the recorded target commit before accepting a candidate. For a contradiction, reread both rules in context and verify the named action yields incompatible instructions. For a false claim, repeat the cited check. Record why each rejected candidate was rejected and retain unchecked claims as unchecked.

For each verified finding, name the file, line and what was checked. Search notes in the project that owns the canon with `bottega note list`. File with `bottega note new` against that project, using `--same-as` when a note already covers the finding. Record the returned note or sighting. Do not file an unverified candidate or change a file.

This step is done when the disposition of every candidate is recorded through `bottega workflow attach` as the step artifact. Cite its returned reference in the closing note. Attachments are deleted when the workflow finishes, so the closing ruling carries the lasting record: the target commit and scope, each note or sighting filed, the rejected candidates with their reasons, and the unchecked claims with theirs. When scope limited coverage, state in that ruling that files outside the review scope were not reviewed.
