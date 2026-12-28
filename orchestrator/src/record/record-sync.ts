// concern: record-sync
/** Batches local outbox rows for the hosted API and applies authoritative per-row results. */
import type { Database } from 'bun:sqlite'
import { hostname } from 'node:os'
import { PLATFORM_SLUG } from '../../../shared/brand.ts'
import { storedMachineNames, writeMachineNames } from '../../../shared/machine-config.ts'
import { recordApiConfigured } from '../../../shared/record-api-url.ts'
import {
  parseRecordSpaceMemberships,
  type RecordSpaceMembership,
} from '../../../shared/record-space-membership.ts'
import { recordSpaceAccessDecision } from '../../../shared/record-space-request.ts'
import { recordWriteSpace } from '../../../shared/record-write-space.ts'
import { db, nowIso, withDatabaseForMigrationStep } from '../database/db.ts'
import { declaredProjectRecordSpace } from '../project/declared-record-space.ts'
import { backfillReleaseRecords } from '../release/release-outbox.ts'
import { backfillReviewRecords } from '../review/review-outbox.ts'
import { backfillRunRecords } from '../run/run-outbox.ts'
import { backfillScoreRecords } from '../score/score-outbox.ts'
import { backfillBriefInjections } from './brief-injection-outbox.ts'
import { backfillContextReviews } from './context-review-outbox.ts'
import { backfillHookEmissions } from './hook-emission-outbox.ts'
import { rememberHostedRecord } from './install-binding-write.ts'
import { backfillLandingEvidenceRecords } from './landing-outbox.ts'
import { machineId, machineNames } from './machine-identity.ts'
import { defaultShortName } from './machine-name.ts'
import { repairContentionRunReferences } from './outbox-contention-repair.ts'
import {
  deferOutboxRow,
  outboxParentIdentityKey,
  outboxRowIsEligible,
  outboxRowPlannedParentKeys,
  outboxRowWaitsForParent,
  type QuarantinedParentHoldAccumulator,
  quarantinedParentHoldResult,
  recordQuarantinedParentsHoldingRow,
  refreshParentDeferredOutboxRows,
} from './outbox-dependency.ts'
import {
  quarantinedOutboxRowSummary,
  quarantinedOutboxRows,
  quarantineOutboxRow,
  retirePendingOutboxKinds,
} from './outbox-quarantine.ts'
import { PENDING_OUTBOX_PREDICATE_SQL, utf8Bytes } from './outbox-read.ts'
import { retireSupersededQuarantinedOutboxRows } from './outbox-supersession.ts'
import { RecordApiRequestError, recordApiClient } from './record-api-client.ts'
import { builtInsEnsured, recordBuiltInsEnsured } from './record-built-ins-identity.ts'
import { pullRecordCache } from './record-cache.ts'
import { uploadMissingWorkflowHistory } from './record-history-upload.ts'
import { type OversizedRecordSyncRow, planRecordSyncBatch } from './record-sync-batch.ts'
import {
  RECORD_SYNC_BATCH_SIZE,
  RECORD_SYNC_CLIENT_MAX_REQUEST_BYTES,
  RECORD_SYNC_MAX_PAYLOAD_BYTES,
  type RecordSyncRequest,
  type RecordSyncRequestRow,
  type RecordSyncResponse,
} from './record-sync-contract.ts'
import type { RecordSyncBatchDependency } from './record-sync-result-decision.ts'
import { applyRecordSyncBatchResults } from './record-sync-results.ts'
import { withholdReviewFunnelDecisionHistory } from './record-sync-review-funnel-decision.ts'
import { RETIRED_OUTBOX_KINDS, RETIRED_OUTBOX_REASON } from './record-sync-service.ts'
import type {
  BlockedOutboxRow,
  HeldRecordSyncRows,
  OutboxRow,
  ParentDeferredOutboxRow,
  Payload,
  RecordSyncOptions,
  RecordSyncResult,
  RoutingHeldOutboxRow,
} from './record-sync-types.ts'

export type {
  RecordSyncOptions,
  RecordSyncResult,
} from './record-sync-types.ts'

export const PENDING_OUTBOX_COUNT_SQL = `SELECT count(*) AS count FROM outbox
  WHERE ${PENDING_OUTBOX_PREDICATE_SQL}`

/** Whether this environment names a hosted record endpoint for synchronization. */
export function recordSyncConfigured(
  environment: Record<string, string | undefined> = process.env,
): boolean {
  return recordApiConfigured(environment)
}

export function outboxOrder(kind: string, id: number): readonly [phase: number, id: number] {
  if (kind === 'run') return [0, id]
  if (kind === 'landing_review_carry' || kind === 'landing_triage_snapshot') return [3, id]
  switch (kind) {
    case 'score':
    case 'review':
    case 'review_lens':
    case 'review_finding':
    case 'review_read':
    case 'review_funnel_decision':
    case 'contention':
      return [2, id]
    default:
      return [1, id]
  }
}

function parsedPayload(source: string): Payload | null {
  try {
    const value = JSON.parse(source)
    return value !== null && typeof value === 'object' && !Array.isArray(value)
      ? (value as Payload)
      : null
  } catch {
    return null
  }
}

function runProjectName(local: Database, runRecordId: unknown): string | null {
  if (runRecordId == null) return null
  return (
    local
      .query<{ name: string }, [string]>(
        'SELECT project.name FROM run JOIN project ON project.record_id=run.project_record_id WHERE run.record_id=?',
      )
      .get(String(runRecordId))?.name ?? null
  )
}

function landingProjectName(local: Database, landingRecordId: unknown): string | null {
  if (landingRecordId == null) return null
  return (
    local
      .query<{ name: string }, [string]>(
        'SELECT project.name FROM landing JOIN project ON project.record_id=landing.project_record_id WHERE landing.record_id=?',
      )
      .get(String(landingRecordId))?.name ?? null
  )
}

function outboxProjectName(kind: string, record: Payload | null, local: Database): string | null {
  if (typeof record?.projectName === 'string' && record.projectName) return record.projectName
  if (kind === 'score' && record) {
    return runProjectName(local, record.id)
  }
  if (kind === 'contention' && record) {
    return runProjectName(local, record.runId) ?? landingProjectName(local, record.landingId)
  }
  if ((kind === 'review_lens' || kind === 'review_finding') && record) {
    return (
      local
        .query<{ name: string }, [string]>(
          'SELECT project.name FROM review JOIN project ON project.record_id=review.project_record_id WHERE review.record_id=?',
        )
        .get(String(record.reviewId))?.name ?? null
    )
  }
  return null
}

function declaredProjectSpace(
  local: Database,
  projectName: string,
  overrides?: Record<string, string>,
): string | null {
  if (overrides?.[projectName] !== undefined)
    return declaredProjectRecordSpace(undefined, overrides[projectName])
  const hasProjects = local
    .query<{ present: number }, []>(
      "SELECT count(*) AS present FROM sqlite_master WHERE type='table' AND name='project'",
    )
    .get()?.present
  if (!hasProjects) return null
  const row = local
    .query<{ settings: string }, [string]>('SELECT settings FROM project WHERE name=?')
    .get(projectName)
  if (!row) return null
  return declaredProjectRecordSpace(row.settings, overrides?.[projectName])
}

function pendingCount(local: Database): number {
  return local.query<{ count: number }, []>(PENDING_OUTBOX_COUNT_SQL).get()!.count
}

function syncRouteError(error: unknown): never {
  if (error instanceof RecordApiRequestError && error.status === 404) {
    throw new Error(
      `hosted record API predates evidence sync; release the hosted API, then retry \`${PLATFORM_SLUG} record sync\``,
    )
  }
  throw error
}

type PlannedBatchRow =
  | { disposition: 'include'; request: RecordSyncRequestRow; parentKeys: string[] }
  | { disposition: 'skip' }
  | { disposition: 'stop' }

type PreparedOutboxRow = {
  row: OutboxRow
  parsed: Payload | null
  payload: string
  payloadBytes: number
}

function planBatchRow(
  candidate: PreparedOutboxRow,
  input: {
    local: Database
    hasBatchRows: boolean
    memberships: ReturnType<typeof parseRecordSpaceMemberships>
    blocked: BlockedOutboxRow[]
    plannedParents: ReadonlyMap<string, readonly number[]>
    quarantinedParentHolds: QuarantinedParentHoldAccumulator
    projectSpaces?: Record<string, string>
    personalSpaceId: string | null
    routingHeld: Map<number, RoutingHeldOutboxRow>
  },
): PlannedBatchRow {
  const { row, parsed } = candidate
  if (parsed) {
    recordQuarantinedParentsHoldingRow(
      input.local,
      row,
      parsed,
      input.quarantinedParentHolds,
      input.plannedParents,
    )
  }
  const parentWait = parsed
    ? outboxRowWaitsForParent(input.local, row, parsed, input.plannedParents)
    : { disposition: 'ready' as const }
  if (parentWait.disposition !== 'ready') {
    return { disposition: input.hasBatchRows ? 'stop' : 'skip' }
  }
  if (parsed && deferOutboxRow(input.local, row, parsed, input.blocked, input.plannedParents))
    return { disposition: 'skip' }
  if (!outboxRowIsEligible(input.local, row)) return { disposition: 'skip' }
  const projectName = outboxProjectName(row.kind, parsed, input.local)
  const declared = projectName
    ? declaredProjectSpace(input.local, projectName, input.projectSpaces)
    : null
  const destination = recordWriteSpace(
    projectName ? { kind: 'project', name: projectName } : { kind: 'personal' },
    {
      declaredSpaces: projectName ? { [projectName]: declared } : {},
      personalSpaceId: input.personalSpaceId,
      memberships: input.memberships,
    },
  )
  if ('refused' in destination) {
    input.routingHeld.set(row.id, { id: row.id, kind: row.kind, reason: destination.remedy })
    return { disposition: 'skip' }
  }
  return {
    disposition: 'include',
    parentKeys: parsed
      ? outboxRowPlannedParentKeys(input.local, row, parsed, input.plannedParents)
      : [],
    request: {
      id: row.id,
      kind: row.kind,
      payload: candidate.payload,
      spaceHint: destination.spaceId,
    },
  }
}

function preparePendingRows(local: Database): Set<PreparedOutboxRow> {
  const rows = local
    .query<OutboxRow, string[]>(
      `SELECT id, kind, row_id, payload FROM outbox
       WHERE ${PENDING_OUTBOX_PREDICATE_SQL}
         AND kind NOT IN (${[...RETIRED_OUTBOX_KINDS].map(() => '?').join(',')})
       ORDER BY id`,
    )
    .all(...RETIRED_OUTBOX_KINDS)
    .sort((left, right) => {
      const [leftPhase, leftId] = outboxOrder(left.kind, left.id)
      const [rightPhase, rightId] = outboxOrder(right.kind, right.id)
      return leftPhase - rightPhase || leftId - rightId
    })
    .map((row) => {
      const payload = outboxPayloadForRecordSync(local, row)
      return {
        row,
        parsed: parsedPayload(payload),
        payload,
        payloadBytes: utf8Bytes(payload),
      }
    })
  return new Set(rows)
}

function sourceProjectRecordId(local: Database, row: OutboxRow): string | null | undefined {
  const queries: Partial<Record<string, string>> = {
    run: `SELECT project.record_id FROM run
      LEFT JOIN project ON project.record_id=run.project_record_id WHERE run.record_id=?`,
    score: `SELECT project.record_id FROM run
      LEFT JOIN project ON project.record_id=run.project_record_id WHERE run.record_id=?`,
    review: `SELECT project.record_id FROM review
      LEFT JOIN project ON project.record_id=review.project_record_id WHERE review.record_id=?`,
    review_lens: `SELECT project.record_id FROM review_lens
      JOIN review ON review.record_id=review_lens.review_record_id
      LEFT JOIN project ON project.record_id=review.project_record_id WHERE review_lens.record_id=?`,
    review_finding: `SELECT project.record_id FROM review_finding
      JOIN review ON review.record_id=review_finding.review_record_id
      LEFT JOIN project ON project.record_id=review.project_record_id WHERE review_finding.record_id=?`,
    review_read: `SELECT project.record_id FROM review_read
      LEFT JOIN project ON project.record_id=review_read.project_record_id WHERE review_read.record_id=?`,
    review_funnel_decision: `SELECT project.record_id FROM review_funnel_decision
      LEFT JOIN project ON project.record_id=review_funnel_decision.project_record_id WHERE review_funnel_decision.record_id=?`,
    landing: `SELECT project.record_id FROM landing
      LEFT JOIN project ON project.record_id=landing.project_record_id WHERE landing.record_id=?`,
    refusal_override: `SELECT project.record_id FROM refusal_override
      LEFT JOIN project ON project.record_id=refusal_override.project_record_id
      WHERE refusal_override.record_id=?`,
    landing_review_carry: `SELECT project.record_id FROM landing_review_carry
      LEFT JOIN project ON project.record_id=landing_review_carry.project_record_id
      WHERE landing_review_carry.record_id=?`,
    landing_triage_snapshot: `SELECT project.record_id FROM landing_triage_snapshot
      LEFT JOIN project ON project.record_id=landing_triage_snapshot.project_record_id
      WHERE landing_triage_snapshot.record_id=?`,
    release: `SELECT project.record_id FROM release_ledger
      LEFT JOIN project ON project.record_id=release_ledger.project_record_id WHERE release_ledger.record_id=?`,
  }
  const query = queries[row.kind]
  if (!query) return undefined
  return (
    local.query<{ record_id: string | null }, [string]>(query).get(row.row_id)?.record_id ?? null
  )
}

/** Returns the exact payload string whose UTF-8 size the sync limit checks. */
export function outboxPayloadForRecordSync(local: Database, row: OutboxRow): string {
  const parsed = parsedPayload(row.payload)
  if (!parsed) return row.payload
  let prepared = parsed
  if (parsed.projectId == null && parsed.projectName != null) {
    const projectId = sourceProjectRecordId(local, row)
    if (projectId !== undefined) {
      prepared = {
        ...parsed,
        projectId,
        ...(projectId ? {} : { projectName: null }),
      }
    }
  }
  if (row.kind === 'review_funnel_decision') {
    prepared = withholdReviewFunnelDecisionHistory(prepared)
  }
  return prepared === parsed ? row.payload : JSON.stringify(prepared)
}

function quarantineOversizedRow(input: {
  row: OutboxRow
  oversized: OversizedRecordSyncRow
  local: Database
  attempted: Set<number>
  now: () => string
}): number {
  const changed = quarantineOutboxRow(
    input.local,
    input.row.id,
    input.row.payload,
    input.oversized.reason,
    input.now(),
  )
  input.attempted.add(input.row.id)
  return changed ? 1 : 0
}

function planTransportCandidate(
  row: OutboxRow,
  payloadBytes: number,
  serializedBytes: number,
  requestBytes: number,
  sendCount: number,
) {
  return planRecordSyncBatch({
    rows: [{ id: row.id, kind: row.kind, payloadBytes, serializedBytes }],
    emptyRequestBytes: requestBytes,
    initialSendCount: sendCount,
    payloadLimit: RECORD_SYNC_MAX_PAYLOAD_BYTES,
    requestLimit: RECORD_SYNC_CLIENT_MAX_REQUEST_BYTES,
    countLimit: RECORD_SYNC_BATCH_SIZE,
  })
}

function quarantinePayloadIfOversized(input: {
  candidateRow: PreparedOutboxRow
  candidates: Set<PreparedOutboxRow>
  local: Database
  attempted: Set<number>
  requestBytes: number
  sendCount: number
  now: () => string
}): number | null {
  const { row, payloadBytes } = input.candidateRow
  if (payloadBytes <= RECORD_SYNC_MAX_PAYLOAD_BYTES) return null
  const oversized = planTransportCandidate(
    row,
    payloadBytes,
    0,
    input.requestBytes,
    input.sendCount,
  ).quarantine[0]
  if (!oversized) throw new Error('oversized payload was not refused')
  const quarantined = quarantineOversizedRow({
    row,
    oversized,
    local: input.local,
    attempted: input.attempted,
    now: input.now,
  })
  input.candidates.delete(input.candidateRow)
  return quarantined
}

function addPlannedRow(input: {
  candidateRow: PreparedOutboxRow
  planned: Extract<PlannedBatchRow, { disposition: 'include' }>
  candidates: Set<PreparedOutboxRow>
  local: Database
  attempted: Set<number>
  rows: RecordSyncRequestRow[]
  localRows: Map<number, OutboxRow>
  dependencies: RecordSyncBatchDependency[]
  plannedParents: Map<string, number[]>
  requestBytes: number
  now: () => string
}): { disposition: 'stop' } | { disposition: 'sent'; requestBytes: number; quarantined: number } {
  const { row, payloadBytes } = input.candidateRow
  const decision = planTransportCandidate(
    row,
    payloadBytes,
    utf8Bytes(JSON.stringify(input.planned.request)),
    input.requestBytes,
    input.rows.length,
  )
  const oversized = decision.quarantine[0]
  if (oversized) {
    const quarantined = quarantineOversizedRow({
      row,
      oversized,
      local: input.local,
      attempted: input.attempted,
      now: input.now,
    })
    input.candidates.delete(input.candidateRow)
    return { disposition: 'sent', requestBytes: input.requestBytes, quarantined }
  }
  if (!decision.send.length) return { disposition: 'stop' }
  input.rows.push(input.planned.request)
  input.localRows.set(row.id, row)
  input.dependencies.push({
    id: row.id,
    sameBatchParentIdGroups: input.planned.parentKeys.map((key) => [
      ...input.plannedParents.get(key)!,
    ]),
  })
  const rowKey = outboxParentIdentityKey(row.kind, row.row_id)
  const identityRows = input.plannedParents.get(rowKey)
  if (identityRows) identityRows.push(row.id)
  else input.plannedParents.set(rowKey, [row.id])
  return { disposition: 'sent', requestBytes: decision.requestBytes, quarantined: 0 }
}

function nextBatch(input: {
  local: Database
  candidates: Set<PreparedOutboxRow>
  attempted: Set<number>
  identity: { id: string; shortName?: string; displayName?: string; name?: string }
  now: () => string
  memberships: ReturnType<typeof parseRecordSpaceMemberships>
  blocked: BlockedOutboxRow[]
  quarantinedParentHolds: QuarantinedParentHoldAccumulator
  projectSpaces?: Record<string, string>
  personalSpaceId: string | null
  routingHeld: Map<number, RoutingHeldOutboxRow>
}): {
  request: RecordSyncRequest
  localRows: Map<number, OutboxRow>
  dependencies: RecordSyncBatchDependency[]
  quarantined: number
} {
  const machine = { ...input.identity, seenAt: input.now() }
  const emptyRequestBytes = utf8Bytes(JSON.stringify({ machine, rows: [] }))
  const rows: RecordSyncRequestRow[] = []
  const localRows = new Map<number, OutboxRow>()
  const dependencies: RecordSyncBatchDependency[] = []
  const plannedParents = new Map<string, number[]>()
  let requestBytes = emptyRequestBytes
  let quarantined = 0
  for (const candidateRow of input.candidates) {
    const { row } = candidateRow
    if (input.attempted.has(row.id)) {
      input.candidates.delete(candidateRow)
      continue
    }
    const payloadQuarantine = quarantinePayloadIfOversized({
      candidateRow,
      candidates: input.candidates,
      local: input.local,
      attempted: input.attempted,
      requestBytes,
      sendCount: rows.length,
      now: input.now,
    })
    if (payloadQuarantine !== null) {
      quarantined += payloadQuarantine
      continue
    }
    const planned = planBatchRow(candidateRow, {
      local: input.local,
      hasBatchRows: rows.length > 0,
      memberships: input.memberships,
      blocked: input.blocked,
      plannedParents,
      quarantinedParentHolds: input.quarantinedParentHolds,
      projectSpaces: input.projectSpaces,
      personalSpaceId: input.personalSpaceId,
      routingHeld: input.routingHeld,
    })
    if (planned.disposition === 'stop') break
    if (planned.disposition === 'skip') continue
    const added = addPlannedRow({
      candidateRow,
      planned,
      candidates: input.candidates,
      local: input.local,
      attempted: input.attempted,
      rows,
      localRows,
      dependencies,
      plannedParents,
      requestBytes,
      now: input.now,
    })
    if (added.disposition === 'stop') break
    quarantined += added.quarantined
    requestBytes = added.requestBytes
    if (rows.length === RECORD_SYNC_BATCH_SIZE) break
  }
  return { request: { machine, rows }, localRows, dependencies, quarantined }
}

function noBatchRemaining(rowCount: number, sentBatch: boolean): boolean {
  return rowCount === 0 && sentBatch
}

async function sendSyncBatch(input: {
  client: { sync: NonNullable<ReturnType<typeof recordApiClient>['sync']> }
  batch: ReturnType<typeof nextBatch>
  local: Database
  attempted: Set<number>
  readOnlyDeferred: Map<string, number>
  held: Map<string, HeldRecordSyncRows>
  now: () => string
}): Promise<{ pushed: number; failed: number; machineNameRefusal?: string }> {
  let response: RecordSyncResponse
  try {
    response = await input.client.sync!(input.batch.request)
  } catch (error) {
    syncRouteError(error)
  }
  return {
    ...applyRecordSyncBatchResults({
      local: input.local,
      batch: input.batch.request.rows,
      localRows: input.batch.localRows,
      dependencies: input.batch.dependencies,
      response,
      attempted: input.attempted,
      readOnlyDeferred: input.readOnlyDeferred,
      held: input.held,
      now: input.now,
    }),
    ...(response.machineNameRefusal ? { machineNameRefusal: response.machineNameRefusal } : {}),
  }
}

async function ensureBatchBuiltIns(
  client: Pick<ReturnType<typeof recordApiClient>, 'ensureSpaceBuiltIns'>,
  local: Database,
  rows: readonly RecordSyncRequestRow[],
  memberships: readonly RecordSpaceMembership[],
): Promise<void> {
  if (!client.ensureSpaceBuiltIns) return
  const spaces = new Set(
    rows.map((row) => row.spaceHint).filter((space): space is string => !!space),
  )
  for (const spaceId of spaces) {
    if (builtInsEnsured(local, spaceId)) continue
    // A space the caller only reads defers its rows; ensuring built-ins there is a refused write.
    if (!recordSpaceAccessDecision('write', spaceId, memberships).allowed) continue
    await client.ensureSpaceBuiltIns({ destinationSpaceId: spaceId })
    recordBuiltInsEnsured(local, spaceId)
  }
}

function completedSyncResult(input: {
  pushed: number
  failed: number
  retired: number
  superseded: number
  repaired: number
  local: Database
  blocked: BlockedOutboxRow[]
  held: Map<string, HeldRecordSyncRows>
  routingHeld: Map<number, RoutingHeldOutboxRow>
  parentDeferred: ParentDeferredOutboxRow[]
  quarantinedParentHolds: QuarantinedParentHoldAccumulator
  readOnlyDeferred: Map<string, number>
  backfill: RecordSyncResult['backfill']
  machineNameRefusal?: string
  historyUploadLines?: string[]
  cachePull?: Pick<
    RecordSyncResult,
    | 'routingPool'
    | 'projectRegister'
    | 'orphans'
    | 'deletesBlocked'
    | 'purgeKept'
    | 'skippedDocs'
    | 'skippedSubjects'
    | 'purgeWarning'
    | 'waitingOnUnregistered'
  >
}): RecordSyncResult {
  return {
    pushed: input.pushed,
    failed: input.failed,
    pending: pendingCount(input.local),
    ...(input.retired ? { retired: input.retired } : {}),
    ...(input.superseded ? { superseded: input.superseded } : {}),
    ...(input.repaired ? { repaired: input.repaired } : {}),
    configured: true,
    ...(input.cachePull?.routingPool ? { routingPool: input.cachePull.routingPool } : {}),
    ...(input.cachePull?.projectRegister
      ? { projectRegister: input.cachePull.projectRegister }
      : {}),
    ...input.cachePull,
    quarantined: quarantinedOutboxRows(input.local).map(quarantinedOutboxRowSummary),
    blocked: input.blocked,
    ...(input.machineNameRefusal ? { machineNameRefusal: input.machineNameRefusal } : {}),
    ...(input.historyUploadLines?.length ? { historyUploadLines: input.historyUploadLines } : {}),
    ...(input.held.size ? { held: [...input.held.values()] } : {}),
    ...(input.routingHeld.size ? { routingHeld: [...input.routingHeld.values()] } : {}),
    ...(input.parentDeferred.length ? { parentDeferred: input.parentDeferred } : {}),
    ...quarantinedParentHoldResult(input.quarantinedParentHolds),
    ...(input.readOnlyDeferred.size
      ? {
          readOnlyDeferred: [...input.readOnlyDeferred].map(([spaceId, rows]) => ({
            spaceId,
            rows,
          })),
        }
      : {}),
    ...(input.backfill ? { backfill: input.backfill } : {}),
  }
}

function cacheFirstSyncedMachineNames(
  options: RecordSyncOptions,
  identity: { shortName?: string; displayName?: string },
  refusal?: string,
): void {
  if (
    options.identity ||
    refusal ||
    storedMachineNames() ||
    !identity.shortName ||
    !identity.displayName
  )
    return
  writeMachineNames({ shortName: identity.shortName, displayName: identity.displayName })
}

async function pullAfterSync(
  options: RecordSyncOptions,
  local: Database,
  identity: NonNullable<Parameters<typeof pullRecordCache>[1]>,
): Promise<
  Pick<
    RecordSyncResult,
    | 'routingPool'
    | 'projectRegister'
    | 'orphans'
    | 'deletesBlocked'
    | 'purgeKept'
    | 'skippedDocs'
    | 'skippedSubjects'
    | 'purgeWarning'
    | 'waitingOnUnregistered'
  >
> {
  if (options.client) return {}
  const pull = await pullRecordCache(local, identity)
  return {
    routingPool: pull.routingPool,
    projectRegister: pull.projectRegister,
    orphans: pull.orphans,
    deletesBlocked: pull.deletesBlocked,
    purgeKept: pull.purgeKept,
    skippedDocs: pull.skippedDocs,
    skippedSubjects: pull.skippedSubjects,
    waitingOnUnregistered: pull.waitingOnUnregistered,
    ...(pull.purgeWarning ? { purgeWarning: pull.purgeWarning } : {}),
  }
}

function syncBackfill(
  local: Database,
  identityId: string,
): NonNullable<RecordSyncResult['backfill']> {
  return {
    ...backfillRunRecords(local, identityId),
    scores: backfillScoreRecords(local, identityId),
    reviews: backfillReviewRecords(local),
    landingEvidence: backfillLandingEvidenceRecords(local),
    briefInjections: backfillBriefInjections(local),
    contextReviews: backfillContextReviews(local),
    hookEmissions: backfillHookEmissions(local),
    releases: backfillReleaseRecords(local),
  }
}

function unconfiguredSyncResult(
  local: Database | undefined,
  identityId: string,
  backfillRequested: boolean | undefined,
): RecordSyncResult {
  const backfill = backfillRequested ? syncBackfill(local!, identityId) : undefined
  return {
    pushed: 0,
    failed: 0,
    pending: 0,
    configured: false,
    quarantined: [],
    blocked: [],
    ...(backfill ? { backfill } : {}),
  }
}

function syncIdentity(options: RecordSyncOptions) {
  const requested = options.identity ?? { id: machineId(), ...machineNames() }
  return { ...requested, name: requested.name ?? defaultShortName(hostname()) }
}

function beginSyncPass(local: Database, requestedNow?: () => string) {
  const now = requestedNow ?? nowIso
  const at = now()
  return {
    now,
    retired: retirePendingOutboxKinds(local, RETIRED_OUTBOX_KINDS, RETIRED_OUTBOX_REASON, at),
    superseded: retireSupersededQuarantinedOutboxRows(local, at),
    repaired: repairContentionRunReferences(local, at),
  }
}

export async function syncRecord(options: RecordSyncOptions = {}): Promise<RecordSyncResult> {
  const configured = recordSyncConfigured(process.env) || Boolean(options.client)
  const identity = syncIdentity(options)
  const local = options.local ?? (configured || options.backfill ? db() : undefined)
  if (!configured) return unconfiguredSyncResult(local, identity.id, options.backfill)
  const writableLocal = local!
  const client = options.client ?? recordApiClient()
  if (!client.sync) throw new Error('record API client does not provide evidence sync')
  const { now, retired, superseded, repaired } = beginSyncPass(writableLocal, options.now)
  const session = await client.whoami()
  const memberships = parseRecordSpaceMemberships(session.memberships)
  const backfill = options.backfill ? syncBackfill(writableLocal, identity.id) : undefined
  const blocked: BlockedOutboxRow[] = []
  let pushed = 0
  let failed = 0
  const readOnlyDeferred = new Map<string, number>()
  const held = new Map<string, HeldRecordSyncRows>()
  const routingHeld = new Map<number, RoutingHeldOutboxRow>()
  const quarantinedParentHolds: QuarantinedParentHoldAccumulator = new Map()
  const attempted = new Set<number>()
  const candidates = preparePendingRows(writableLocal)
  let sentBatch = false
  let machineNameRefusal: string | undefined
  for (;;) {
    const batch = nextBatch({
      local: writableLocal,
      candidates,
      attempted,
      identity,
      now,
      memberships,
      blocked,
      quarantinedParentHolds,
      projectSpaces: options.projectSpaces,
      personalSpaceId: session.personalSpaceId,
      routingHeld,
    })
    failed += batch.quarantined
    if (noBatchRemaining(batch.request.rows.length, sentBatch)) break
    await ensureBatchBuiltIns(client, writableLocal, batch.request.rows, memberships)
    const applied = await sendSyncBatch({
      client: { sync: client.sync },
      batch,
      local: writableLocal,
      attempted,
      readOnlyDeferred,
      held,
      now,
    })
    sentBatch = true
    pushed += applied.pushed
    failed += applied.failed
    machineNameRefusal ??= applied.machineNameRefusal
    if (!batch.request.rows.length) break
  }
  cacheFirstSyncedMachineNames(options, identity, machineNameRefusal)
  const history = options.skipHistoryUpload
    ? { failed: 0, lines: [], skipped: true }
    : await uploadMissingWorkflowHistory(
        client as ReturnType<typeof recordApiClient>,
        undefined,
        options.historyUploadWithDatabase ?? withDatabaseForMigrationStep,
      )
  failed += history.failed
  const cachePull = await pullAfterSync(options, writableLocal, session)
  rememberHostedRecord(writableLocal)
  const parentDeferred = refreshParentDeferredOutboxRows(writableLocal)
  return completedSyncResult({
    pushed,
    failed,
    retired,
    superseded,
    repaired,
    local: writableLocal,
    blocked,
    held,
    routingHeld,
    parentDeferred,
    quarantinedParentHolds,
    readOnlyDeferred,
    backfill,
    machineNameRefusal,
    historyUploadLines: history.lines,
    cachePull,
  })
}
