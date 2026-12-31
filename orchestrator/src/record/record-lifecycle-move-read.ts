// concern: pages of lifecycle workflow children
import type { LifecycleObligation, LifecycleStepText } from '../../../shared/lifecycle-contract.ts'
import { nullableRecordIso, recordIso } from '../../../shared/record-timestamp.ts'
import { type MoveRow, rows } from './record-lifecycle-move-sql.ts'
import { jsonColumn } from './record-lifecycle-rows.ts'

export type LifecycleMovePage = { changeId: string; after?: string | null; limit: number }

export function lifecycleObligationRow(row: MoveRow, sqlite: boolean): LifecycleObligation {
  return {
    id: String(row.id),
    stageAttemptId: String(row.stage_attempt_id),
    stepOrdinal: Number(row.step_ordinal),
    stepSlug: String(row.step_slug),
    floor: String(row.floor),
    requirePullRequest: Boolean(row.require_pull_request),
    expectedExitCode: Number(row.expected_exit_code),
    expectedStatus: String(row.expected_status),
    floorDeferrable: Boolean(row.floor_deferrable),
    reason: String(row.reason),
    sessionId: row.session_id as string | null,
    createdAt: recordIso(row.created_at),
    operatorRuling: Boolean(row.operator_ruling),
    satisfiedAt: nullableRecordIso(row.satisfied_at),
    satisfiedStepOrdinal: row.satisfied_step_ordinal as number | null,
    satisfiedStepSlug: row.satisfied_step_slug as string | null,
    satisfiedEvidence: jsonColumn(
      row.satisfied_evidence,
      sqlite,
    ) as LifecycleObligation['satisfiedEvidence'],
    abandonedAt: nullableRecordIso(row.abandoned_at),
    abandonedReason: row.abandoned_reason as string | null,
  }
}

export function* obligationStatements(page: LifecycleMovePage, sqlite: boolean, spaceId?: string) {
  const id = sqlite ? 'record_id' : 'id'
  const result = yield* rows(
    `SELECT child.*,child.${id} AS id FROM workflow_obligation child
     JOIN lifecycle_stage_attempt a ON a.id=child.stage_attempt_id
     JOIN lifecycle_change c ON c.id=a.change_id
     WHERE a.change_id=? AND a.step IS NOT NULL AND c.workflow_version_id IS NOT NULL
       ${spaceId ? 'AND c.space_id=? AND child.space_id=c.space_id' : ''}
       ${page.after ? `AND child.${id}>?` : ''}
     ORDER BY child.${id} LIMIT ?`,
    page.changeId,
    ...(spaceId ? [spaceId] : []),
    ...(page.after ? [page.after] : []),
    page.limit + 1,
  )
  return result.map((row) => lifecycleObligationRow(row, sqlite))
}

function textRow(row: MoveRow): LifecycleStepText {
  return {
    id: String(row.id),
    stageAttemptId: String(row.stage_attempt_id),
    stepOrdinal: row.step_ordinal as number | null,
    stepSlug: row.step_slug as string | null,
    body: String(row.body ?? ''),
    createdAt: nullableRecordIso(row.created_at),
    copy: row.copy_id
      ? {
          id: String(row.copy_id),
          stageAttemptId: String(row.copy_attempt_id),
          taskDocumentReference: String(row.task_document_reference),
          copiedAt: recordIso(row.copied_at),
        }
      : null,
  }
}

export function* textStatements(page: LifecycleMovePage, sqlite: boolean, spaceId?: string) {
  const id = sqlite ? 'record_id' : 'id'
  const result = yield* rows(
    `WITH steps AS (
       SELECT a.id${spaceId ? ',c.space_id' : ''} FROM lifecycle_stage_attempt a
       JOIN lifecycle_change c ON c.id=a.change_id
       WHERE a.change_id=? AND a.step IS NOT NULL AND c.workflow_version_id IS NOT NULL
       ${spaceId ? 'AND c.space_id=?' : ''}
     ), texts AS (
       SELECT t.${id} AS id,t.stage_attempt_id,t.step_ordinal,t.step_slug,t.body,t.created_at
       FROM workflow_step_text t JOIN steps s ON s.id=t.stage_attempt_id
       WHERE 1=1 ${spaceId ? 'AND t.space_id=s.space_id' : ''}
       ${page.after ? `AND t.${id}>?` : ''}
     ), copies AS (
       SELECT cp.${id} AS copy_id,cp.workflow_text_record_id AS id,cp.stage_attempt_id AS copy_attempt_id,
         cp.task_document_reference,cp.copied_at
       FROM workflow_text_copy cp JOIN steps s ON s.id=cp.stage_attempt_id
       WHERE 1=1 ${spaceId ? 'AND cp.space_id=s.space_id' : ''}
       ${page.after ? 'AND cp.workflow_text_record_id>?' : ''}
     )
     SELECT id,COALESCE(t.stage_attempt_id,cp.copy_attempt_id) AS stage_attempt_id,
       t.step_ordinal,t.step_slug,t.body,t.created_at,cp.copy_id,cp.copy_attempt_id,
       cp.task_document_reference,cp.copied_at
     FROM texts t FULL OUTER JOIN copies cp USING (id)
     ORDER BY id LIMIT ?`,
    page.changeId,
    ...(spaceId ? [spaceId] : []),
    ...(page.after ? [page.after, page.after] : []),
    page.limit + 1,
  )
  return result.map(textRow)
}
