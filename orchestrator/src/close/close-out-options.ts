// concern: close-out invocation options

import type { ReleaseChangeTree } from './close-out-change-tree.ts'
import type { CloseOutPreparation, CloseOutTaskFlowClient } from './close-out-preparation.ts'
import type { CloseOutIntent } from './tree-keep-decision.ts'

export type CloseOutOptions = {
  intent: CloseOutIntent
  dryRun?: boolean
  discardRun?: boolean
  /** The issue coordinator explicitly releases its own completed attempts. */
  releaseOwnIssueLease?: boolean
  /** Exact path proved adoptable by sweep for this release row. Only used in a dry run. */
  releaseCheckoutAdoptionPreview?: string
  lockTimeoutMs?: number
  extraPids?: number[]
  pgid?: number | null
  closeOutLeaseHeld?: boolean
  taskFlowClient?: CloseOutTaskFlowClient
  releaseChangeTree: ReleaseChangeTree
}

export type CloseOutPreparedOptions = CloseOutOptions & {
  cursorWorktrees: CloseOutPreparation['cursorWorktrees']
}
