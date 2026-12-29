// concern: cli composition
/** Binds release-at-commit policy to the detached checkout lifecycle. */

import { type ReleaseAtCommitReport, releaseAtCommit } from '../release/release-at-commit.ts'
import { createReleaseCheckout } from '../release/release-checkout-tree.ts'

export function releaseAtCommitFromHookTree(input: {
  project: string
  rung: string
  commit: string
}): Promise<ReleaseAtCommitReport> {
  return releaseAtCommit({ ...input, lifecycle: { create: createReleaseCheckout } })
}
