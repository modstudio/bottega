// concern: transactional writes for the lifecycle move
import { isDeepStrictEqual } from 'node:util'
import type {
  LifecycleFlowMove,
  LifecycleFlowPosition,
} from '../../../shared/lifecycle-contract.ts'
import { LIFECYCLE_STAGES } from '../../../shared/lifecycle-stages.ts'
import { newRecordId } from '../../../shared/record-id.ts'
import { recordIso } from '../../../shared/record-timestamp.ts'
import { writeMoveChildren } from './record-lifecycle-move-children.ts'
import { decideLifecycleMove } from './record-lifecycle-move-decision.ts'
import { type MoveRow, type MoveStatements, one } from './record-lifecycle-move-sql.ts'
import { LifecycleMoveRefusal, lifecycleRefusal } from './record-lifecycle-refusal.ts'
import { attemptRow, changeRow } from './record-lifecycle-rows.ts'

type Store = { sqlite: true } | { sqlite: false; spaceId: string }

function flowChange(row: MoveRow, sqlite: boolean): LifecycleFlowPosition['change'] {
  const json = (val: unknown) =>
    sqlite && typeof val === 'string' ? JSON.parse(val) : (val ?? null)
  return {
    ...changeRow(row),
    workflowVersionId: row.workflow_version_id as string | null,
    catalogueVersionId: row.catalogue_version_id as string | null,
    arguments: json(row.arguments),
    stepPlan: json(row.step_plan),
  }
}

function* selectAttempts(id: string, input: LifecycleFlowMove, sqlite: boolean) {
  const current = yield* one(
    "SELECT * FROM lifecycle_stage_attempt WHERE change_id=? AND step IS NOT NULL AND status IN ('running','waiting') LIMIT 1",
    id,
  )
  const key = input.open?.idempotencyKey
  const keyed = key
    ? yield* one(
        'SELECT * FROM lifecycle_stage_attempt WHERE change_id=? AND idempotency_key=?',
        id,
        key,
      )
    : undefined
  const namedId = input.close?.attemptId ?? input.resume?.attemptId ?? input.wait?.attemptId
  const named = namedId
    ? yield* one('SELECT * FROM lifecycle_stage_attempt WHERE change_id=? AND id=?', id, namedId)
    : undefined
  const record = (row?: MoveRow) => (row ? attemptRow(row, sqlite) : null)
  return { current: record(current), keyed: record(keyed), named: record(named) }
}

function* writeChange(
  change: LifecycleFlowPosition['change'],
  input: LifecycleFlowMove,
  now: string,
  sqlite: boolean,
) {
  const pin = input.pin
  const stage = input.open?.stage
  const oldStage = change.currentStage
  const currentStage =
    stage && (!oldStage || LIFECYCLE_STAGES.indexOf(stage) > LIFECYCLE_STAGES.indexOf(oldStage))
      ? stage
      : oldStage
  if (
    pin &&
    !isDeepStrictEqual(pin, {
      workflowVersionId: change.workflowVersionId,
      catalogueVersionId: change.catalogueVersionId,
      arguments: change.arguments,
      stepPlan: change.stepPlan,
    })
  ) {
    const row = yield* one(
      'UPDATE lifecycle_change SET workflow_version_id=?, catalogue_version_id=?, arguments=?::jsonb, step_plan=?::jsonb, current_stage=?, updated_at=? WHERE id=? RETURNING *',
      pin.workflowVersionId,
      pin.catalogueVersionId,
      JSON.stringify(pin.arguments),
      JSON.stringify(pin.stepPlan),
      currentStage,
      now,
      change.id,
    )
    return flowChange(row!, sqlite)
  }
  if (currentStage !== oldStage) {
    const row = yield* one(
      'UPDATE lifecycle_change SET current_stage=?,updated_at=? WHERE id=? RETURNING *',
      currentStage,
      now,
      change.id,
    )
    return flowChange(row!, sqlite)
  }
  return change
}

function* openAttempt(
  change: LifecycleFlowPosition['change'],
  open: NonNullable<LifecycleFlowMove['open']>,
  epoch: number,
  now: string,
  store: Store,
) {
  const scope = store.sqlite ? [] : [store.spaceId]
  const row = yield* one(
    `INSERT INTO lifecycle_stage_attempt
       (id,${store.sqlite ? '' : 'space_id,'}project_id,change_id,stage,step,status,epoch,idempotency_key,
        started_at,created_at,updated_at,attempt)
     VALUES (?,${store.sqlite ? '' : '?,'}?,?,?,?,'running',?,?,?,?,?,
       (SELECT COALESCE(MAX(attempt),0)+1 FROM lifecycle_stage_attempt WHERE change_id=? AND stage=?))
     RETURNING *`,
    newRecordId(),
    ...scope,
    change.projectId,
    change.id,
    open.stage,
    open.step,
    epoch,
    open.idempotencyKey,
    now,
    now,
    now,
    change.id,
    open.stage,
  )
  return attemptRow(row!, store.sqlite)
}

export function* moveFlowStatements(
  id: string,
  input: LifecycleFlowMove,
  store: Store,
  localNow?: string,
): MoveStatements<LifecycleFlowPosition> {
  const row = store.sqlite
    ? yield* one('SELECT * FROM lifecycle_change WHERE id=?', id)
    : yield* one(
        'SELECT * FROM lifecycle_change WHERE id=? AND space_id=? FOR UPDATE',
        id,
        store.spaceId,
      )
  const change = row ? flowChange(row, store.sqlite) : null
  const clock = localNow ?? recordIso((yield* one('SELECT clock_timestamp() AS now'))!.now)
  if (
    !change ||
    change.ownerSession !== input.session ||
    change.epoch !== input.epoch ||
    !change.leaseUntil ||
    change.leaseUntil < clock
  )
    throw new LifecycleMoveRefusal(lifecycleRefusal.fenced(change))
  const attempts = yield* selectAttempts(id, input, store.sqlite)
  const ruling = decideLifecycleMove(change, input, attempts)
  if (ruling.repeat) return { change, attempt: ruling.open }

  const saved = yield* writeChange(change, input, clock, store.sqlite)
  let attempt = ruling.open
  if (ruling.patch && attempt) {
    const patch = ruling.patch
    const row = yield* one(
      'UPDATE lifecycle_stage_attempt SET status=?, outputs=?::jsonb, wait_name=?, wait_payload=?::jsonb, ended_at=?, epoch=?, updated_at=? WHERE id=? RETURNING *',
      patch.status,
      JSON.stringify(patch.outputs),
      patch.waitName,
      JSON.stringify(patch.waitPayload),
      input.close?.endedAt ?? null,
      input.epoch,
      clock,
      attempt.id,
    )
    attempt = input.close ? null : attemptRow(row!, store.sqlite)
  }
  const opened = input.open
    ? yield* openAttempt(saved, input.open, input.epoch, clock, store)
    : null
  yield* writeMoveChildren(saved, input, store, opened?.id)
  return { change: saved, attempt: opened ?? attempt }
}
