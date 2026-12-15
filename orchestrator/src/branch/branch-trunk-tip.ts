// concern: branch-trunk-tip
/**
 * Knows how landing selects a fetched trunk. Must not know how Git is run or
 * which environment it uses.
 */

import type { AncestryAnswer } from '../../../shared/lineage-answer.ts'

export function landingTrunkRef(
  trunk: string,
  facts: { remoteTrackingRefExists: boolean; localIsAncestorOfRemote: AncestryAnswer },
): string {
  // Any non-yes answer selects the local trunk, as the old empty catch did.
  return facts.remoteTrackingRefExists && facts.localIsAncestorOfRemote.kind === 'yes'
    ? `origin/${trunk}`
    : trunk
}

export function resolveLandingTrunkTip(
  trunk: string,
  git: (args: string[]) => string,
  ancestry: (ancestor: string, descendant: string) => AncestryAnswer,
): string {
  let remoteTrackingRefExists = false
  try {
    git(['show-ref', '--verify', '--quiet', `refs/remotes/origin/${trunk}`])
    remoteTrackingRefExists = true
  } catch {}

  const localIsAncestorOfRemote = remoteTrackingRefExists
    ? ancestry(trunk, `origin/${trunk}`)
    : { kind: 'no' as const }
  const ref = landingTrunkRef(trunk, {
    remoteTrackingRefExists,
    localIsAncestorOfRemote,
  })
  return git(['rev-parse', '--verify', '--end-of-options', `${ref}^{commit}`])
}
