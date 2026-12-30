// concern: canon-mirror-hooks
/** Runs the mirror's git commands without project hooks, and keeps the one message rule they held. */

import { attributionFindings } from '../../../shared/attribution-markers.ts'
import { PLATFORM_SLUG } from '../../../shared/brand.ts'

/**
 * The mirror's checkout lacks the project setup hooks need. Canon is scanned for secrets at write
 * time, and the pull request's required checks judge the copy. `--no-verify` would still run
 * prepare-commit-msg.
 */
export const GIT_WITHOUT_HOOKS = ['git', '-c', 'core.hooksPath=/dev/null'] as const

/** The body carries each revision's free-text reason, which no other check reads. */
export function assertNoAttributionInMirrorMessage(subject: string, body: string): void {
  const [finding] = attributionFindings(`${subject}\n\n${body}`)
  if (!finding) return
  throw new Error(
    `the canon mirror's commit message credits an AI: ${finding.text}; record the canon row again with a clean reason: ${PLATFORM_SLUG} doc set --scope canon --reason "<reason>"`,
  )
}
