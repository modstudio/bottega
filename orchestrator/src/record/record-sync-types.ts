// concern: record-sync
/** Plain local types for hosted-record synchronization. */
import type { Database } from 'bun:sqlite'
import type { backfillReleaseRecords } from '../release/release-outbox.ts'
import type { ReviewRecordBackfillResult } from '../review/review-outbox.ts'
import type { RunRecordBackfillResult } from '../run/run-outbox.ts'
import type { LandingEvidenceBackfillResult } from './landing-outbox.ts'
import type { QuarantinedOutboxRowSummary } from './outbox-quarantine.ts'
import type { RecordApiClient } from './record-api-client.ts'
import type { WaitingOnUnregisteredProject } from './record-cache-doc-deferrals.ts'
import type { ProjectRegisterPullResult } from './record-cache-projects.ts'
import type { RoutingPoolPullResult } from './record-routing-pool.ts'

export type OutboxRow = { id: number; kind: string; row_id: string; payload: string }
export type { RecordPayload as Payload } from './record-sync-contract.ts'
export type BlockedOutboxRow = {
  id: number
  kind: string
  parentRecordId: string
  reason?: string
  cause?: 'run-never-sent'
}
export type HeldRecordSyncRows = { kind: string; rows: number; reason: string }
export type RoutingHeldOutboxRow = { id: number; kind: string; reason: string }
export type ParentDeferredOutboxRow = {
  id: number
  kind: string
  cause: 'live-run' | 'unsynced-parent'
  reason: string
}
export type QuarantinedParentHold = {
  id: number
  kind: string
  quarantinedAt: string
  rows: number
}

export type RecordSyncResult = {
  pushed: number
  failed: number
  pending: number
  retired?: number
  superseded?: number
  repaired?: number
  configured: boolean
  routingPool?: RoutingPoolPullResult
  projectRegister?: ProjectRegisterPullResult
  orphans?: number
  deletesBlocked?: number
  purgeKept?: number
  skippedDocs?: number
  skippedSubjects?: number
  purgeWarning?: string
  waitingOnUnregistered?: WaitingOnUnregisteredProject[]
  quarantined: QuarantinedOutboxRowSummary[]
  blocked: BlockedOutboxRow[]
  machineNameRefusal?: string
  historyUploadLines?: string[]
  held?: HeldRecordSyncRows[]
  routingHeld?: RoutingHeldOutboxRow[]
  parentDeferred?: ParentDeferredOutboxRow[]
  quarantinedParentHolds?: QuarantinedParentHold[]
  readOnlyDeferred?: { spaceId: string; rows: number }[]
  backfill?: RunRecordBackfillResult & {
    scores: number
    reviews: ReviewRecordBackfillResult
    landingEvidence: LandingEvidenceBackfillResult
    briefInjections: number
    contextReviews: number
    hookEmissions: number
    releases: ReturnType<typeof backfillReleaseRecords>
  }
}

export type RecordSyncOptions = {
  backfill?: boolean
  local?: Database
  now?: () => string
  identity?: { id: string; shortName?: string; displayName?: string; name?: string }
  projectSpaces?: Record<string, string>
  historyUploadWithDatabase?: <T>(action: (database: Database) => Promise<T>) => Promise<T>
  skipHistoryUpload?: boolean
  client?: {
    whoami: RecordApiClient['whoami']
    sync: NonNullable<RecordApiClient['sync']>
    readTaskFlowPresence?: RecordApiClient['readTaskFlowPresence']
    importTaskFlow?: RecordApiClient['importTaskFlow']
    importQuestion?: RecordApiClient['importQuestion']
    ensureSpaceBuiltIns?: RecordApiClient['ensureSpaceBuiltIns']
  }
}
