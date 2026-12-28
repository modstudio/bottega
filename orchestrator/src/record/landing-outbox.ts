// concern: landing-outbox
/** Knows how local landing history and operational evidence become hosted-record mutations. Must not know Postgres. */
import type { Database } from 'bun:sqlite'
import { PLATFORM_SPACE_ID } from '../../../shared/record/schema.ts'
import { hasRecordIdShape, newRecordId } from '../../../shared/record-id.ts'
import {
  SLOW_STATEMENT_BUCKET_PREDICATE,
  slowStatementBucketStart,
} from '../database/slow-statements.ts'
import { runReferenceBlockReason } from '../run/synthetic-lifecycle-job.ts'
import { machineId } from './machine-identity.ts'

import { insertOutboxRow, refreshPendingOutboxRow } from './outbox-enqueue.ts'
import { PENDING_OUTBOX_PREDICATE_SQL } from './outbox-read.ts'
import { stringifyOutboxPayload } from './outbox-sanitize.ts'

export type LandingEvidenceBackfillResult = {
  enqueuedLandings: number
  enqueuedOverrides: number
  enqueuedCarries: number
  enqueuedTriageSnapshots: number
  enqueuedContentions: number
  enqueuedFlakes: number
  enqueuedPullRequestCi: number
}

type LocalRow = Record<string, unknown>
const json = (value: unknown): unknown => (value == null ? null : JSON.parse(String(value)))
const nowIso = (): string => new Date().toISOString()
const enqueue = (
  database: Database,
  kind: string,
  recordId: string,
  value: Record<string, unknown>,
  at: string,
): void => {
  const payload = stringifyOutboxPayload(kind, value)
  insertOutboxRow(database, {
    recordId: newRecordId(),
    kind,
    rowId: recordId,
    payload,
    createdAt: at,
  })
}

function buildLandingRecordPayload(row: LocalRow, machineId: string, at: string) {
  return {
    id: row.record_id,
    spaceId: PLATFORM_SPACE_ID,
    projectId: row.project_record_id,
    projectName: row.project_name,
    machineId,
    localId: null,
    branch: row.branch,
    tip: row.tip,
    trunkBefore: row.trunk_before,
    status: row.status,
    error: row.error,
    sessionId: row.session_id,
    startedAt: row.started_at,
    finishedAt: row.finished_at,
    pathSet: json(row.path_set),
    requestedAt: row.requested_at,
    steps: json(row.steps),
    causingLandingId: row.causing_landing_record_id,
    createdAt: row.started_at,
    updatedAt: at,
  }
}

function buildRefusalOverrideRecordPayload(row: LocalRow, machineId: string, at: string) {
  return {
    id: row.record_id,
    spaceId: PLATFORM_SPACE_ID,
    projectId: row.project_record_id,
    projectName: row.project_name,
    machineId,
    code: row.code,
    type: row.type,
    who: row.who,
    sessionId: row.session_id,
    subjectKind: row.subject_kind,
    subjectId: row.subject_id,
    reason: row.reason,
    disposition: row.disposition,
    at: row.at,
    branch: row.branch,
    tip: row.tip,
    tree: row.tree,
    patchId: row.patch_id,
    zeroContextPatchId: row.zero_context_patch_id,
    pathSet: json(row.path_set),
    attribution: row.attribution,
    missingLenses: json(row.missing_lenses),
    rulingId: row.ruling_id,
    spentAt: row.spent_at,
    createdAt: row.at,
    updatedAt: at,
  }
}

function buildLandingReviewCarryRecordPayload(row: LocalRow, machineId: string, at: string) {
  return {
    id: row.record_id,
    spaceId: PLATFORM_SPACE_ID,
    projectId: row.project_record_id,
    projectName: row.project_name,
    machineId,
    localId: null,
    branch: row.branch,
    tip: row.tip,
    tree: row.tree,
    reviewId: row.review_record_id,
    reviewedCommit: row.reviewed_commit,
    reviewedTree: row.reviewed_tree,
    patchId: row.patch_id,
    zeroContextPatchId: row.zero_context_patch_id,
    oldBase: row.old_base,
    newBase: row.new_base,
    sessionId: row.session_id,
    at: row.at,
    createdAt: row.at,
    updatedAt: at,
  }
}

function buildLandingTriageSnapshotRecordPayload(row: LocalRow, machineId: string, at: string) {
  const reviewRecordIds = json(row.review_record_ids)
  if (
    !Array.isArray(reviewRecordIds) ||
    reviewRecordIds.some((id) => !hasRecordIdShape(String(id)))
  ) {
    throw new Error('landing triage snapshot review_record_ids must be a UUID array')
  }
  return {
    id: row.record_id,
    spaceId: PLATFORM_SPACE_ID,
    projectId: row.project_record_id,
    projectName: row.project_name,
    machineId,
    localId: null,
    branch: row.branch,
    tip: row.tip,
    tree: row.tree,
    prNumber: row.pr_number,
    reviewIds: reviewRecordIds,
    patchId: row.patch_id,
    zeroContextPatchId: row.zero_context_patch_id,
    tier: row.tier,
    lensRounds: row.lens_rounds,
    findingCount: row.finding_count,
    admissionPath: row.admission_path,
    readId: row.read_record_id,
    overrideId: row.override_record_id,
    sessionId: row.session_id,
    at: row.at,
    createdAt: row.at,
    updatedAt: at,
  }
}

function buildContentionRecordPayload(row: LocalRow, machineId: string, at: string) {
  const blockedRun = runReferenceBlockReason(
    row.run_record_id as string | null,
    row.run_job as string | null,
  )
  return {
    id: row.record_id,
    spaceId: PLATFORM_SPACE_ID,
    machineId,
    localId: null,
    at: row.at,
    sessionId: row.session_id,
    resourceKind: row.resource_kind,
    resourceKey: row.resource_key,
    eventKind: row.event_kind,
    durationMs: row.duration_ms,
    occurrences: row.occurrences,
    cause: row.cause,
    hostLoad: json(row.host_load),
    runId: blockedRun ? null : row.run_record_id,
    landingId: row.landing_record_id,
    createdAt: row.at,
    updatedAt: at,
  }
}

function buildTestFlakeRecordPayload(row: LocalRow, machineId: string, at: string) {
  return {
    id: row.record_id,
    spaceId: PLATFORM_SPACE_ID,
    projectName: null,
    machineId,
    localId: null,
    test: row.test,
    file: row.file,
    loadAtFailure: json(row.load_at_failure),
    signal: row.signal,
    at: row.at,
    createdAt: row.at,
    updatedAt: at,
  }
}

function buildPullRequestCiPayload(row: LocalRow, machine: string, at: string) {
  return {
    id: row.record_id,
    spaceId: PLATFORM_SPACE_ID,
    projectId: row.project_record_id,
    projectName: row.project_name,
    machineId: machine,
    localId: null,
    prNumber: row.pr_number,
    recordKind: row.record_kind,
    complete: row.complete == null ? null : Boolean(row.complete),
    error: row.error,
    workflowRunId: row.workflow_run_id,
    runAttempt: row.run_attempt,
    workflowName: row.workflow_name,
    event: row.event,
    headCommit: row.head_commit,
    conclusion: row.conclusion,
    failedJobs: json(row.failed_jobs),
    workflowCreatedAt: row.workflow_created_at,
    workflowCompletedAt: row.workflow_completed_at,
    recordedAt: row.recorded_at,
    createdAt: row.recorded_at,
    updatedAt: at,
  }
}

export function enqueuePullRequestCi(database: Database, recordId: string, at = nowIso()): void {
  const row = database
    .query<LocalRow, [string]>(`SELECT ci.*,project.name AS project_name
    FROM pull_request_ci ci LEFT JOIN project ON project.record_id=ci.project_record_id
    WHERE ci.record_id=?`)
    .get(recordId)
  if (!row) throw new Error(`pull request CI record ${recordId} does not exist`)
  const value = buildPullRequestCiPayload(row, machineId(), at)
  const pending = database
    .query<{ id: number }, [string]>(
      `SELECT id FROM outbox WHERE kind='pull_request_ci' AND row_id=? AND ${PENDING_OUTBOX_PREDICATE_SQL} ORDER BY id DESC LIMIT 1`,
    )
    .get(recordId)
  if (pending) {
    refreshPendingOutboxRow(database, {
      id: pending.id,
      payload: stringifyOutboxPayload('pull_request_ci', value),
      createdAt: at,
    })
  } else {
    enqueue(database, 'pull_request_ci', recordId, value, at)
  }
}

function enqueueLanding(database: Database, recordId: string, at = nowIso()): void {
  const row = database
    .query<LocalRow, [string]>(
      `SELECT landing.record_id,landing.branch,landing.tip,landing.trunk_before,landing.status,
              landing.error,landing.session_id,landing.started_at,landing.finished_at,landing.path_set,
              landing.requested_at,landing.steps,landing.causing_landing_record_id,
              project.name AS project_name, project.record_id AS project_record_id
       FROM landing LEFT JOIN project ON project.record_id=landing.project_record_id
       WHERE landing.record_id=?`,
    )
    .get(recordId)
  if (!row) throw new Error(`landing ${recordId} does not exist and cannot be enqueued`)
  const value = buildLandingRecordPayload(row, machineId(), at)
  enqueue(database, 'landing', String(row.record_id), value, at)
}

export function enqueueRefusalOverride(database: Database, recordId: string, at = nowIso()): void {
  const row = database
    .query<LocalRow, [string]>(
      `SELECT refusal_override.record_id,refusal_override.code,refusal_override.type,refusal_override.who,
              refusal_override.session_id,refusal_override.subject_kind,refusal_override.subject_id,
              refusal_override.reason,refusal_override.disposition,refusal_override.at,refusal_override.branch,
              refusal_override.tip,refusal_override.tree,refusal_override.patch_id,
              refusal_override.zero_context_patch_id,refusal_override.path_set,refusal_override.attribution,
              refusal_override.missing_lenses,refusal_override.ruling_id,refusal_override.spent_at,
              project.name AS project_name, project.record_id AS project_record_id FROM refusal_override
       LEFT JOIN project ON project.record_id=refusal_override.project_record_id
       WHERE refusal_override.record_id=?`,
    )
    .get(recordId)
  if (!row) throw new Error(`refusal override ${recordId} does not exist and cannot be enqueued`)
  const value = buildRefusalOverrideRecordPayload(row, machineId(), at)
  enqueue(database, 'refusal_override', String(row.record_id), value, at)
}

export function enqueueLandingTriageSnapshot(
  database: Database,
  recordId: string,
  at = nowIso(),
): void {
  const row = database
    .query<LocalRow, [string]>(
      `SELECT snapshot.record_id,snapshot.branch,snapshot.tip,snapshot.tree,snapshot.pr_number,
              snapshot.review_record_ids,snapshot.patch_id,snapshot.zero_context_patch_id,snapshot.tier,snapshot.lens_rounds,
              snapshot.finding_count,snapshot.admission_path,snapshot.override_record_id,snapshot.at,
              snapshot.read_record_id,snapshot.session_id,
              project.name AS project_name, project.record_id AS project_record_id
       FROM landing_triage_snapshot snapshot
       LEFT JOIN project ON project.record_id=snapshot.project_record_id
       WHERE snapshot.record_id=?`,
    )
    .get(recordId)
  if (!row?.record_id) throw new Error(`landing triage snapshot ${recordId} does not exist`)
  enqueue(
    database,
    'landing_triage_snapshot',
    String(row.record_id),
    buildLandingTriageSnapshotRecordPayload(row, machineId(), at),
    at,
  )
}

function enqueueLandingReviewCarry(database: Database, recordId: string, at = nowIso()): void {
  const row = database
    .query<LocalRow, [string]>(
      `SELECT carry.record_id,carry.branch,carry.tip,carry.tree,carry.review_record_id,
              carry.reviewed_commit,carry.reviewed_tree,carry.patch_id,carry.zero_context_patch_id,carry.old_base,carry.new_base,
              carry.session_id,carry.at,project.name AS project_name, project.record_id AS project_record_id
       FROM landing_review_carry carry LEFT JOIN project ON project.record_id=carry.project_record_id
       WHERE carry.record_id=?`,
    )
    .get(recordId)
  if (!row)
    throw new Error(`landing review carry ${recordId} does not exist and cannot be enqueued`)
  const value = buildLandingReviewCarryRecordPayload(row, machineId(), at)
  enqueue(database, 'landing_review_carry', String(row.record_id), value, at)
}

export function enqueueContention(database: Database, recordId: string, at = nowIso()): void {
  const row = database
    .query<LocalRow, [string]>(
      `SELECT contention.record_id,contention.at,contention.session_id,contention.resource_kind,
              contention.resource_key,contention.event_kind,contention.duration_ms,contention.occurrences,contention.cause,
              contention.landing_record_id,contention.host_load,run.record_id AS run_record_id,run.job AS run_job
       FROM contention LEFT JOIN run ON run.record_id=contention.run_record_id
       WHERE contention.record_id=?`,
    )
    .get(recordId)
  if (!row) throw new Error(`contention ${recordId} does not exist and cannot be enqueued`)
  const value = buildContentionRecordPayload(row, machineId(), at)
  enqueue(database, 'contention', String(row.record_id), value, at)
}

export function enqueueClosedSlowStatementContentions(
  database: Database,
  closedAtOrAfter: string,
  closedBefore: string,
): number {
  const rows = database
    .query<{ record_id: string }, [string, string]>(
      `SELECT record_id FROM contention
       WHERE ${SLOW_STATEMENT_BUCKET_PREDICATE}
         AND at>=? AND at<?
         AND NOT EXISTS (SELECT 1 FROM outbox WHERE kind='contention' AND row_id=contention.record_id)
       ORDER BY at,record_id`,
    )
    .all(closedAtOrAfter, closedBefore)
  for (const row of rows) enqueueContention(database, row.record_id)
  return rows.length
}

function enqueueTestFlake(database: Database, recordId: string, at = nowIso()): void {
  const row = database
    .query<LocalRow, [string]>(
      'SELECT record_id,test,file,load_at_failure,signal,at FROM test_flake WHERE record_id=?',
    )
    .get(recordId)
  if (!row) throw new Error(`test flake ${recordId} does not exist and cannot be enqueued`)
  const value = buildTestFlakeRecordPayload(row, machineId(), at)
  enqueue(database, 'test_flake', String(row.record_id), value, at)
}

export function backfillLandingEvidenceRecords(
  database: Database,
  now = Date.now(),
): LandingEvidenceBackfillResult {
  const backfill = (table: string, kind: string, enqueueRow: (recordId: string) => void) => {
    const rows = database
      .query<{ record_id: string }, [string]>(
        `SELECT record_id FROM ${table} WHERE NOT EXISTS
         (SELECT 1 FROM outbox WHERE kind=? AND row_id=${table}.record_id) ORDER BY record_id`,
      )
      .all(kind)
    for (const row of rows) enqueueRow(row.record_id)
    return rows.length
  }
  return {
    enqueuedLandings: backfill('landing', 'landing', (id) => enqueueLanding(database, id)),
    enqueuedOverrides: backfill('refusal_override', 'refusal_override', (id) =>
      enqueueRefusalOverride(database, id),
    ),
    enqueuedCarries: backfill('landing_review_carry', 'landing_review_carry', (id) =>
      enqueueLandingReviewCarry(database, id),
    ),
    enqueuedTriageSnapshots: backfill('landing_triage_snapshot', 'landing_triage_snapshot', (id) =>
      enqueueLandingTriageSnapshot(database, id),
    ),
    enqueuedContentions: enqueueContentionBackfill(database, now),
    enqueuedFlakes: backfill('test_flake', 'test_flake', (id) => enqueueTestFlake(database, id)),
    enqueuedPullRequestCi: backfill('pull_request_ci', 'pull_request_ci', (id) =>
      enqueuePullRequestCi(database, id),
    ),
  }
}

function enqueueContentionBackfill(database: Database, now: number): number {
  const openHour = slowStatementBucketStart(now)
  const rows = database
    .query<{ record_id: string }, [string]>(
      `SELECT record_id FROM contention WHERE NOT EXISTS
         (SELECT 1 FROM outbox WHERE kind='contention' AND row_id=contention.record_id)
       AND (NOT (${SLOW_STATEMENT_BUCKET_PREDICATE}) OR at<?) ORDER BY record_id`,
    )
    .all(openHour)
  for (const row of rows) enqueueContention(database, row.record_id)
  return rows.length
}
