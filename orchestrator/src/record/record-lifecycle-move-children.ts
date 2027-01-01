// concern: workflow child mutations within a lifecycle move
import { isDeepStrictEqual } from 'node:util'
import { maskHostedTableWrite } from '../../../shared/hosted-secret-mask.ts'
import type {
  LifecycleFlowMove,
  LifecycleFlowPosition,
} from '../../../shared/lifecycle-contract.ts'
import { recordIso } from '../../../shared/record-timestamp.ts'
import { type MoveValue, one, rows } from './record-lifecycle-move-sql.ts'
import {
  LifecycleMoveRefusal,
  lifecycleMoveRefusal as refusal,
} from './record-lifecycle-refusal.ts'
import { jsonColumn } from './record-lifecycle-rows.ts'

type ChildTable = 'workflow_obligation' | 'workflow_step_text' | 'workflow_text_copy'
type Context = { changeId: string; idColumn: string; spaceId?: string; opened?: string }
type Child = Record<string, MoveValue>

type ObligationInsert = NonNullable<NonNullable<LifecycleFlowMove['obligations']>['add']>[number]
type TextInsert = NonNullable<NonNullable<LifecycleFlowMove['texts']>['add']>[number]

function textColumns(row: TextInsert) {
  return {
    step_ordinal: row.stepOrdinal,
    step_slug: row.stepSlug,
    body: row.body,
    created_at: row.createdAt,
  }
}

function obligationColumns(row: ObligationInsert) {
  return {
    step_ordinal: row.stepOrdinal,
    step_slug: row.stepSlug,
    floor: row.floor,
    require_pull_request: row.requirePullRequest,
    expected_exit_code: row.expectedExitCode,
    expected_status: row.expectedStatus,
    floor_deferrable: row.floorDeferrable,
    reason: row.reason,
    session_id: row.sessionId,
    created_at: row.createdAt,
    operator_ruling: row.operatorRuling,
  }
}

function stale(context: Context): never {
  throw new LifecycleMoveRefusal(refusal.stale(context.changeId))
}

function different(context: Context, id: string): never {
  throw new LifecycleMoveRefusal(refusal.childKey(context.changeId, id))
}

function* attemptTarget(context: Context, target: string) {
  const id = target === 'open' ? context.opened : target
  if (
    !id ||
    !(yield* one(
      'SELECT id FROM lifecycle_stage_attempt WHERE change_id=? AND id=? AND step IS NOT NULL',
      context.changeId,
      id,
    ))
  )
    stale(context)
  return id
}

function* ownedChild(context: Context, table: ChildTable, id: string) {
  const child = yield* one(
    `SELECT child.* FROM ${table} child JOIN lifecycle_stage_attempt a ON a.id=child.stage_attempt_id
     WHERE a.change_id=? AND a.step IS NOT NULL AND child.${context.idColumn}=?`,
    context.changeId,
    id,
  )
  if (!child) stale(context)
  return child
}

function equalValue(stored: unknown, expected: MoveValue, column: string) {
  if (typeof expected === 'boolean') return stored === expected || stored === Number(expected)
  if (stored && expected !== null && column.endsWith('_at'))
    return recordIso(stored) === recordIso(expected)
  return isDeepStrictEqual(stored, expected)
}

function* existingInsert(context: Context, table: ChildTable, id: string, body: Child) {
  const existing = yield* one(`SELECT * FROM ${table} WHERE ${context.idColumn}=?`, id)
  if (!existing) return false
  if (Object.entries(body).some(([column, value]) => !equalValue(existing[column], value, column)))
    different(context, id)
  return true
}

function* insert(context: Context, table: ChildTable, id: string, body: Child) {
  const fields = {
    [context.idColumn]: id,
    ...(context.spaceId === undefined ? {} : { space_id: context.spaceId }),
    ...body,
  }
  const result = yield* rows(
    `INSERT INTO ${table} (${Object.keys(fields).join(',')})
     VALUES (${Object.keys(fields)
       .map(() => '?')
       .join(',')})
     ON CONFLICT DO NOTHING RETURNING ${context.idColumn}`,
    ...Object.values(fields),
  )
  return result.length > 0
}

/** A copy outlives its removed text and shows that a repeated add or removal is already done. */
function* removedAfterCopy(context: Context, textId: string) {
  const found = yield* one(
    `SELECT a.change_id FROM workflow_text_copy cp LEFT JOIN lifecycle_stage_attempt a
       ON a.id=cp.stage_attempt_id AND a.step IS NOT NULL
     WHERE cp.workflow_text_record_id=?
       AND NOT EXISTS (SELECT 1 FROM workflow_step_text t WHERE t.${context.idColumn}=cp.workflow_text_record_id)`,
    textId,
  )
  if (found && found.change_id !== context.changeId) different(context, textId)
  return found !== undefined
}

function* add(
  context: Context,
  table: 'workflow_obligation' | 'workflow_step_text',
  { id, target }: { id: string; target: string },
  values: Child,
) {
  const body = { ...values, stage_attempt_id: yield* attemptTarget(context, target) }
  const masked = table === 'workflow_step_text' ? maskHostedTableWrite(table, body) : body
  if (yield* existingInsert(context, table, id, masked)) return false
  if (yield* insert(context, table, id, masked)) return true
  if (yield* existingInsert(context, table, id, masked)) return false
  different(context, id)
}

function* copy(context: Context, row: NonNullable<LifecycleFlowMove['copies']>[number]) {
  const { id, target, ...values } = row
  const body = maskHostedTableWrite('workflow_text_copy', {
    workflow_text_record_id: values.workflowTextRecordId,
    task_document_reference: values.taskDocumentReference,
    copied_at: values.copiedAt,
    stage_attempt_id: yield* attemptTarget(context, target),
  })
  if (yield* existingInsert(context, 'workflow_text_copy', id, body)) return false
  yield* ownedChild(context, 'workflow_step_text', row.workflowTextRecordId)
  if (yield* insert(context, 'workflow_text_copy', id, body)) return true
  if (yield* existingInsert(context, 'workflow_text_copy', id, body)) return false
  const winner = yield* one(
    'SELECT task_document_reference FROM workflow_text_copy WHERE workflow_text_record_id=?',
    row.workflowTextRecordId,
  )
  if (!winner || winner.task_document_reference !== body.task_document_reference)
    different(context, row.workflowTextRecordId)
  return false
}

function sameEvidence(stored: unknown, expected: unknown) {
  return expected === undefined || isDeepStrictEqual(jsonColumn(stored ?? null, true), expected)
}

function* updateObligation(context: Context, id: string, data: Child, evidence?: unknown) {
  const stored = yield* ownedChild(context, 'workflow_obligation', id)
  if (stored.satisfied_at || stored.abandoned_at) {
    const repeat = Object.entries(data).every(([column, value]) =>
      equalValue(stored[column], value, column),
    )
    if (repeat && sameEvidence(stored.satisfied_evidence, evidence)) return false
    stale(context)
  }
  const set = Object.keys(data).map((column) => `${column}=?`)
  const values = Object.values(data)
  if (evidence !== undefined) {
    set.push('satisfied_evidence=?::jsonb')
    values.push(evidence === null ? null : JSON.stringify(evidence))
  }
  yield* rows(
    `UPDATE workflow_obligation SET ${set.join(',')} WHERE ${context.idColumn}=?`,
    ...values,
    id,
  )
  return true
}

/** Unmet obligations follow the flow into its next round. */
export function* carryOpenObligations(fromChangeId: string, attemptId: string) {
  yield* rows(
    `UPDATE workflow_obligation SET stage_attempt_id=?
     WHERE satisfied_at IS NULL AND abandoned_at IS NULL
       AND stage_attempt_id IN (SELECT id FROM lifecycle_stage_attempt WHERE change_id=?)`,
    attemptId,
    fromChangeId,
  )
}

export function* writeMoveChildren(
  change: LifecycleFlowPosition['change'],
  input: LifecycleFlowMove,
  store: { sqlite: true } | { sqlite: false; spaceId: string },
  opened?: string,
) {
  const context = {
    changeId: change.id,
    idColumn: store.sqlite ? 'record_id' : 'id',
    spaceId: store.sqlite ? undefined : store.spaceId,
    opened,
  }
  const { obligations, texts, copies } = input
  if (!change.workflowVersionId && (obligations || texts || copies)) stale(context)
  const obligationChanged = yield* writeObligations(context, obligations)
  const textChanged = yield* writeTexts(context, texts, copies)
  return obligationChanged || textChanged
}

function* writeObligations(context: Context, obligations: LifecycleFlowMove['obligations']) {
  let changed = false
  for (const row of obligations?.add ?? [])
    changed = (yield* add(context, 'workflow_obligation', row, obligationColumns(row))) || changed
  for (const { id, satisfiedEvidence, ...data } of obligations?.satisfy ?? [])
    changed =
      (yield* updateObligation(
        context,
        id,
        {
          satisfied_at: data.satisfiedAt,
          satisfied_step_ordinal: data.satisfiedStepOrdinal,
          satisfied_step_slug: data.satisfiedStepSlug,
        },
        satisfiedEvidence,
      )) || changed
  for (const { id, ...data } of obligations?.abandon ?? [])
    changed =
      (yield* updateObligation(context, id, {
        abandoned_at: data.abandonedAt,
        abandoned_reason: data.abandonedReason,
      })) || changed
  return changed
}

function* writeTexts(
  context: Context,
  texts: LifecycleFlowMove['texts'],
  copies: LifecycleFlowMove['copies'],
) {
  let changed = false
  for (const row of texts?.add ?? [])
    if (!(yield* removedAfterCopy(context, row.id)))
      changed = (yield* add(context, 'workflow_step_text', row, textColumns(row))) || changed
  for (const row of copies ?? []) changed = (yield* copy(context, row)) || changed
  for (const id of texts?.remove ?? []) {
    if (yield* removedAfterCopy(context, id)) continue
    yield* ownedChild(context, 'workflow_step_text', id)
    yield* rows(`DELETE FROM workflow_step_text WHERE ${context.idColumn}=?`, id)
    changed = true
  }
  return changed
}
