#!/usr/bin/env bun
// Refuses a commit range that credits an AI or a test identity. The pre-push hook and CI call it,
// so it needs the installed packages and no Bottega store.
import { COMMIT_LOG_ARGS, commitFindings, IDENTITY_REMEDY } from '../shared/attribution-markers.ts'
import { startBoundedSync } from '../shared/bounded-process.ts'

const revisions = process.argv.slice(2)
if (!revisions.length) {
  console.error('commit-identity: pass a git revision range, for example origin/main..HEAD')
  process.exit(1)
}
const log = startBoundedSync(['git', 'log', ...COMMIT_LOG_ARGS, ...revisions, '--'], {
  budget: 'git-plumbing',
  env: { ...process.env },
})
if (log.exitCode !== 0) {
  console.error(
    `commit-identity: git log failed; fetch the full history of the range: ${log.stderr.toString().trim()}`,
  )
  process.exit(1)
}
const findings = commitFindings(log.stdout.toString())
for (const { source, line, text } of findings) {
  console.error(`commit-identity: ${source.slice(0, 12)}:${line}: ${text}`)
}
if (findings.length) {
  console.error(
    `commit-identity: remedy: ${IDENTITY_REMEDY}; then rewrite each commit above with an interactive rebase, resetting its author and removing its attribution lines`,
  )
  process.exit(1)
}
