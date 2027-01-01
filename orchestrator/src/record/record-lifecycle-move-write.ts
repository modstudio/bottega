// concern: transactional writes for the lifecycle move

import { PLATFORM_SLUG } from '../../../shared/brand.ts'
import {
  clearLifecycleTreeArguments,
  LIFECYCLE_LEASE_MAX_SECONDS,
  type LifecycleFlowMove,
  type LifecycleFlowPosition,
} from '../../../shared/lifecycle-contract.ts'
import { LIFECYCLE_OPEN_STEP_STATUSES_SQL } from '../../../shared/lifecycle-stages.ts'
import { newRecordId } from '../../../shared/record-id.ts'
import { recordIso } from '../../../shared/record-timestamp.ts'
import { roundSuccessorSql } from '../identity/lifecycle-flow-identity.ts'
import { writeMoveChildren } from './record-lifecycle-move-children.ts'
import {
  changedPin,
  decideLifecycleMove,
  lifecycleStageAfterMove,
} from './record-lifecycle-move-decision.ts'
import { type MoveRow, type MoveStatements, one } from './record-lifecycle-move-sql.ts'
import {
  LifecycleMoveRefusal,
  lifecycleMoveRefusal,
  lifecycleRefusal,
} from './record-lifecycle-refusal.ts'
import { attemptRow, flowChangeRow } from './record-lifecycle-rows.ts'

type Store = { sqlite: true } | { sqlite: false; spaceId: string }

function* selectAttempts(id: string, input: LifecycleFlowMove, sqlite: boolean) {
  const current = yield* one(
    `SELECT * FROM lifecycle_stage_attempt WHERE change_id=? AND step IS NOT NULL AND status IN (${LIFECYCLE_OPEN_STEP_STATUSES_SQL}) LIMIT 1`,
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
  const namedId =
    input.close?.attemptId ??
    input.resume?.attemptId ??
    input.wait?.attemptId ??
    input.record?.attemptId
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
  const pin = changedPin(change, input.pin)
  const oldStage = change.currentStage
  const currentStage = lifecycleStageAfterMove(oldStage, input.open)
  if (pin) {
    const row = yield* one(
      'UPDATE lifecycle_change SET workflow_version_id=?, catalogue_version_id=?, arguments=?::jsonb, step_plan=?::jsonb, mode=?, current_stage=?, updated_at=? WHERE id=? RETURNING *',
      pin.workflowVersionId,
      pin.catalogueVersionId,
      JSON.stringify(pin.arguments),
      JSON.stringify(pin.stepPlan),
      pin.mode,
      currentStage,
      now,
      change.id,
    )
    return flowChangeRow(row!, sqlite)
  }
  if (currentStage !== oldStage) {
    const row = yield* one(
      'UPDATE lifecycle_change SET current_stage=?,updated_at=? WHERE id=? RETURNING *',
      currentStage,
      now,
      change.id,
    )
    return flowChangeRow(row!, sqlite)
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
        started_at,created_at,updated_at,outputs,attempt)
     VALUES (?,${store.sqlite ? '' : '?,'}?,?,?,?,'running',?,?,?,?,?,?::jsonb,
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
    JSON.stringify(open.outputs ?? []),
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
  const change = row ? flowChangeRow(row, store.sqlite) : null
  const clock = localNow ?? recordIso((yield* one('SELECT clock_timestamp() AS now'))!.now)
  if (change?.outcome === 'done' && input.round) {
    const repeated = yield* repeatRound(change, input, store)
    if (repeated) return repeated
  }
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

  return input.round
    ? yield* writeRound(change, input, store, ruling, clock)
    : yield* writeStepMove(change, input, store, ruling, clock)
}

function* writeStepMove(
  change: LifecycleFlowPosition['change'],
  input: LifecycleFlowMove,
  store: Store,
  ruling: Extract<Ruling, { repeat: false }>,
  clock: string,
) {
  const saved = yield* writeChange(change, input, clock, store.sqlite)
  const { open, patch } = ruling
  const stamp = open ? laterThanAttempt(clock, open.updatedAt) : clock
  const opened = input.open ? yield* replaceAttempt(saved, input, store, ruling, stamp) : null
  const updated =
    !opened && open && patch ? yield* writeAttempt(open, input, store, stamp, patch) : open
  const childrenChanged = yield* writeMoveChildren(saved, input, store, opened?.id)
  if (opened) return { change: saved, attempt: opened }
  const attempt =
    open && !patch && (saved !== change || childrenChanged)
      ? yield* writeAttempt(open, input, store, stamp, undefined)
      : updated
  return { change: saved, attempt: input.close ? null : attempt }
}

type Ruling = ReturnType<typeof decideLifecycleMove>
type Patch = Extract<Ruling, { repeat: false }>['patch']

function laterThanAttempt(clock: string, updatedAt: string) {
  return new Date(Math.max(Date.parse(clock), Date.parse(updatedAt) + 1)).toISOString()
}

function* replaceAttempt(
  change: LifecycleFlowPosition['change'],
  input: LifecycleFlowMove,
  store: Store,
  ruling: Ruling,
  stamp: string,
) {
  if (ruling.open && ruling.patch)
    yield* writeAttempt(ruling.open, input, store, stamp, ruling.patch)
  return yield* openAttempt(change, input.open!, input.epoch, stamp, store)
}

function* writeAttempt(
  attempt: NonNullable<Ruling['open']>,
  input: LifecycleFlowMove,
  store: Store,
  stamp: string,
  patch: Patch,
) {
  const row = patch
    ? yield* one(
        'UPDATE lifecycle_stage_attempt SET status=?, outputs=?::jsonb, wait_name=?, wait_payload=?::jsonb, ended_at=?, epoch=?, updated_at=? WHERE id=? RETURNING *',
        patch.status,
        JSON.stringify(patch.outputs),
        patch.waitName,
        JSON.stringify(patch.waitPayload),
        input.close?.endedAt ?? null,
        input.epoch,
        stamp,
        attempt.id,
      )
    : yield* one(
        'UPDATE lifecycle_stage_attempt SET updated_at=? WHERE id=? RETURNING *',
        stamp,
        attempt.id,
      )
  return attemptRow(row!, store.sqlite)
}

function* repeatRound(
  source: LifecycleFlowPosition['change'],
  input: LifecycleFlowMove,
  store: Store,
) {
  const row = yield* one(
    roundSuccessorSql,
    input.round!.id,
    source.projectId,
    source.number,
    source.attempt,
  )
  if (!row) return null
  const change = flowChangeRow(row, store.sqlite)
  if (change.ownerSession !== input.session)
    throw new LifecycleMoveRefusal(lifecycleRefusal.fenced(change))
  const { keyed } = yield* selectAttempts(change.id, input, store.sqlite)
  if (keyed?.step !== input.open?.step || keyed?.stage !== input.open?.stage) return null
  return { change, attempt: keyed }
}

function* checkRound(change: LifecycleFlowPosition['change']) {
  const landed = yield* one(
    "SELECT id FROM lifecycle_stage_attempt WHERE change_id=? AND stage='land' AND status='done' LIMIT 1",
    change.id,
  )
  if (!landed)
    throw new LifecycleMoveRefusal(
      lifecycleMoveRefusal.round(
        'the flow has no completed landing',
        `${PLATFORM_SLUG} workflow next`,
      ),
    )
  const resource = yield* one(
    `SELECT r.kind,r.path,r.name,COALESCE(r.branch,tree.branch) AS branch FROM lifecycle_resource r
      LEFT JOIN lifecycle_resource tree ON tree.change_id=r.change_id AND tree.kind='tree'
      WHERE r.change_id=? AND (r.observed<>'absent' OR r.observed_at IS NULL)
      ORDER BY CASE WHEN r.kind='tree' THEN 0 ELSE 1 END,r.id LIMIT 1`,
    change.id,
  )
  if (!resource) return
  const branch = resource.branch ?? (change.arguments as { branch?: string } | null)?.branch
  const remedy = branch
    ? `${PLATFORM_SLUG} tree ship-cleanup ${branch}`
    : `${PLATFORM_SLUG} change reconcile ${change.id}`
  throw new LifecycleMoveRefusal(
    lifecycleMoveRefusal.round(
      `the flow still owns ${resource.kind} ${resource.path ?? resource.name ?? branch ?? ''}`.trim(),
      remedy,
    ),
  )
}

function* insertRound(
  change: LifecycleFlowPosition['change'],
  input: LifecycleFlowMove,
  store: Store,
  stamp: string,
) {
  const scope = store.sqlite ? '' : 'space_id,'
  const owner = [change.ownerSession, change.ownerMachine]
  const lease = new Date(Date.parse(stamp) + 1000 * LIFECYCLE_LEASE_MAX_SECONDS).toISOString()
  const row = yield* one(
    `INSERT INTO lifecycle_change
      (id,${scope}project_id,task_key,number,kind,attempt,mode,current_stage,
       workflow_version_id,catalogue_version_id,arguments,step_plan,
       owner_session,owner_machine,lease_until,epoch,current_at,created_at,updated_at)
     SELECT ?,${scope}project_id,task_key,number,kind,
       (SELECT MAX(other.attempt)+1 FROM lifecycle_change other
         WHERE other.project_id=source.project_id AND other.task_key=source.task_key),
       mode,?,workflow_version_id,catalogue_version_id,?::jsonb,step_plan,
       ?,?,?,1,?,?,?
     FROM lifecycle_change source WHERE source.id=? RETURNING *`,
    input.round!.id,
    input.open!.stage,
    JSON.stringify(clearLifecycleTreeArguments(change.arguments as Record<string, unknown>)),
    ...owner,
    lease,
    stamp,
    stamp,
    stamp,
    change.id,
  )
  return flowChangeRow(row!, store.sqlite)
}

function* writeRound(
  change: LifecycleFlowPosition['change'],
  input: LifecycleFlowMove,
  store: Store,
  ruling: Extract<Ruling, { repeat: false }>,
  clock: string,
) {
  yield* checkRound(change)
  const closing = ruling.open!
  const stamp = laterThanAttempt(clock, closing.updatedAt)
  yield* writeAttempt(closing, input, store, stamp, ruling.patch)
  yield* one(
    `UPDATE lifecycle_change SET outcome='done',owner_session=NULL,owner_machine=NULL,
       lease_until=NULL,updated_at=? WHERE id=? RETURNING id`,
    stamp,
    change.id,
  )
  const next = yield* insertRound(change, input, store, stamp)
  const attempt = yield* openAttempt(next, input.open!, next.epoch, stamp, store)
  const { obligations } = input
  yield* writeMoveChildren(
    change,
    { ...input, obligations: { abandon: obligations?.abandon } },
    store,
  )
  yield* one(
    `UPDATE workflow_obligation SET stage_attempt_id=?
     WHERE satisfied_at IS NULL AND abandoned_at IS NULL
       AND stage_attempt_id IN (SELECT id FROM lifecycle_stage_attempt WHERE change_id=?)`,
    attempt.id,
    change.id,
  )
  yield* writeMoveChildren(
    next,
    { ...input, obligations: { add: obligations?.add } },
    store,
    attempt.id,
  )
  return { change: next, attempt }
}
