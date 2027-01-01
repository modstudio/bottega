// concern: atomic conversion of a legacy plan to a numbered lifecycle flow
import {
  furthestLifecycleStage,
  LIFECYCLE_STAGES,
  type LifecycleStage,
} from '../../../shared/lifecycle-stages.ts'
import { newRecordId } from '../../../shared/record-id.ts'
import { LIVE_RUN_STATUS_SQL } from '../run/run-status.ts'
import type {
  LifecycleConversion,
  LifecycleConversionResult,
} from './record-lifecycle-conversion-input.ts'
import { type MoveRow, type MoveStatements, one, rows } from './record-lifecycle-move-sql.ts'
import { closeConvertedPlan, planForConversion } from './record-task-flow-conversion.ts'

type Store = { sqlite: boolean; spaceId: string }
const epoch = '1970-01-01T00:00:00.000Z'

function* activeChanges(
  input: LifecycleConversion,
  bound: string | null,
  { sqlite, spaceId }: Store,
) {
  return yield* rows(
    `SELECT id, number, current_stage, epoch, owner_session, owner_machine, lease_until FROM lifecycle_change
       WHERE project_id=? AND upper(task_key)=upper(?) AND outcome IS NULL ${sqlite ? '' : 'AND space_id=?'}
       ORDER BY CASE WHEN number IS NOT NULL THEN 0 WHEN ${sqlite ? 'id' : 'id::text'}=? THEN 1 ELSE 2 END, attempt DESC LIMIT 1${sqlite || !input.apply ? '' : ' FOR UPDATE'}`,
    input.projectId,
    input.taskKey,
    ...(sqlite ? [] : [spaceId]),
    bound,
  )
}

function* skipBusyPlan(input: LifecycleConversion, { sqlite, spaceId }: Store) {
  const question = yield* one(
    `SELECT 1 FROM question WHERE workflow_cursor_record_id=?
     AND answered_at IS NULL AND closed_at IS NULL ${sqlite ? '' : 'AND space_id=?'} LIMIT 1`,
    input.cursorId,
    ...(sqlite ? [] : [spaceId]),
  )
  if (question) return 'open question'
  const run = yield* one(
    `SELECT 1 FROM run WHERE cursor_record_id=?
     AND status IN ${LIVE_RUN_STATUS_SQL} ${sqlite ? '' : 'AND project_id=? AND space_id=?'} LIMIT 1`,
    input.cursorId,
    ...(sqlite ? [] : [input.projectId, spaceId]),
  )
  if (input.localRun || run) return 'live run'
  return null
}

function liveLease(existing: MoveRow | undefined, at: string) {
  const until = existing?.lease_until
  return existing?.owner_session &&
    until != null &&
    (until instanceof Date ? until.getTime() : Date.parse(String(until))) > Date.parse(at)
    ? existing
    : undefined
}

function* versionInDestination(
  table: 'workflow_version' | 'step_catalogue_version',
  id: string,
  store: Store,
) {
  return store.sqlite
    ? yield* one(`SELECT 1 FROM ${table} WHERE record_id=? AND space_id IS NULL`, id)
    : yield* one(`SELECT 1 FROM ${table} WHERE id=? AND space_id=?`, id, store.spaceId)
}

function* pinPlan(
  input: LifecycleConversion,
  store: Store,
  cursor: MoveRow,
  existing: MoveRow | undefined,
  at: string,
) {
  const pin = input.pin!
  const id = String(existing?.id ?? newRecordId())
  const stage = furthestLifecycleStage(
    (existing?.current_stage as LifecycleStage | null) ?? null,
    pin.stage,
  )
  const lease = liveLease(existing, at)
  const values = [
    Number(cursor.number),
    input.kind,
    input.kind,
    stage,
    pin.workflowVersionId,
    pin.catalogueVersionId,
    JSON.stringify(pin.arguments),
    JSON.stringify(pin.stepPlan ?? null),
    (lease ? lease.owner_session : cursor.session_id) as string | null,
    (lease ? lease.owner_machine : cursor.machine) as string | null,
    lease
      ? (lease.lease_until instanceof Date
          ? lease.lease_until
          : new Date(String(lease.lease_until))
        ).toISOString()
      : epoch,
    at,
    at,
  ] as const
  if (existing) {
    yield* rows(
      `UPDATE lifecycle_change SET task_key=?,number=?,kind=?,mode=?,current_stage=?,workflow_version_id=?,
       catalogue_version_id=?,arguments=?::jsonb,step_plan=?::jsonb,owner_session=?,owner_machine=?,
       lease_until=?,current_at=?,updated_at=? WHERE id=?`,
      input.taskKey,
      ...values,
      id,
    )
  } else {
    yield* rows(
      `INSERT INTO lifecycle_change
       (id,${store.sqlite ? '' : 'space_id,'}project_id,task_key,number,kind,mode,current_stage,
        workflow_version_id,catalogue_version_id,arguments,step_plan,owner_session,owner_machine,
        lease_until,current_at,updated_at,created_at,attempt)
       VALUES (?,${store.sqlite ? '' : '?,'}?,?,?,?,?,?,?,? ,?::jsonb,?::jsonb,?,?,?,?,?,?,
        (SELECT COALESCE(MAX(attempt),0)+1 FROM lifecycle_change WHERE project_id=? AND upper(task_key)=upper(?)))`,
      id,
      ...(store.sqlite ? [] : [store.spaceId]),
      input.projectId,
      input.taskKey,
      ...values,
      at,
      input.projectId,
      input.taskKey,
    )
  }
  yield* rows(
    `INSERT INTO lifecycle_stage_attempt (id,${store.sqlite ? '' : 'space_id,'}project_id,change_id,
       stage,step,status,epoch,outputs,started_at,created_at,updated_at,attempt)
     VALUES (?,${store.sqlite ? '' : '?,'}?,?,?,'start','running',?,?::jsonb,?,?,?,
       (SELECT COALESCE(MAX(attempt),0)+1 FROM lifecycle_stage_attempt WHERE change_id=? AND stage=?))`,
    newRecordId(),
    ...(store.sqlite ? [] : [store.spaceId]),
    input.projectId,
    id,
    pin.stage,
    Number(existing?.epoch ?? 0),
    JSON.stringify(pin.trail),
    at,
    at,
    at,
    id,
    pin.stage,
  )
}

export function* convertPlanStatements(
  input: LifecycleConversion,
  store: Store,
  at: string,
): MoveStatements<LifecycleConversionResult> {
  const cursor = yield* planForConversion(input, store.sqlite, store.spaceId)
  if (!cursor)
    return { action: 'failed', reason: 'plan changed since listing; rerun workflow convert' }
  const busy = yield* skipBusyPlan(input, store)
  if (busy) return { action: 'skip', reason: busy }
  if (input.state === 'done' || input.state === 'dropped') {
    const reason = `task is ${input.state}`
    if (input.apply)
      yield* closeConvertedPlan(input, store.sqlite, at, Number(cursor.ordinal), reason)
    return { action: 'abandon', reason }
  }
  const args =
    typeof cursor.arguments === 'string' ? JSON.parse(cursor.arguments) : cursor.arguments
  const bound = typeof args?.change === 'string' ? args.change : null
  const [existing] = yield* activeChanges(input, bound, store)
  if (existing?.number != null)
    return { action: 'skip', reason: `task already has open flow ${existing.number}` }
  const lease = liveLease(existing, at)
  if (lease && lease.owner_session !== cursor.session_id)
    return {
      action: 'skip',
      reason: `change has a live lease held by session ${lease.owner_session}`,
    }
  const stage = existing?.current_stage as LifecycleStage | null | undefined
  if (stage && LIFECYCLE_STAGES.indexOf(stage) > LIFECYCLE_STAGES.indexOf('implement'))
    return { action: 'skip', reason: `change is at ${stage}` }
  if (input.apply) {
    if (!input.pin)
      return { action: 'failed', reason: 'work definition unavailable; rerun workflow convert' }
    if (!(yield* versionInDestination('workflow_version', input.pin.workflowVersionId, store)))
      return {
        action: 'failed',
        reason: 'workflow version is unavailable in the destination space; run workflow import',
      }
    if (
      !(yield* versionInDestination('step_catalogue_version', input.pin.catalogueVersionId, store))
    )
      return {
        action: 'failed',
        reason: 'catalogue version is unavailable in the destination space; run workflow import',
      }
    yield* pinPlan(input, store, cursor, existing, at)
    yield* closeConvertedPlan(input, store.sqlite, at, Number(cursor.ordinal))
  }
  return { action: 'convert', kind: input.kind }
}
