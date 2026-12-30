// concern: record-lifecycle
/** The only SQL adapter for hosted lifecycle changes and fenced stage attempts. */

import type { SQL } from 'bun'
import {
  attemptTransitionAllowed,
  type LifecycleAttemptRecord,
  type LifecycleAttemptWrite,
  type LifecycleChangeOpenResult,
  type LifecycleChangeRecord,
  type LifecycleClaimClear,
  type LifecycleClaimRecord,
  type LifecycleClaimTake,
  type LifecycleCloseResult,
  type LifecycleCloseWrite,
  type LifecycleFlowAssign,
  type LifecycleFlowFence,
  type LifecycleFlowOpen,
  type LifecycleFlowResult,
  type LifecycleResourceIntentWrite,
  type LifecycleResourceObservationWrite,
  type LifecycleResourceRecord,
  type LifecycleStageFailureCount,
  type LifecycleTenant,
} from '../../../shared/lifecycle-contract.ts'
import {
  FORWARD_LIFECYCLE_STAGES,
  LIFECYCLE_STAGES,
  type LifecycleStage,
  type LifecycleStageStatus,
} from '../../../shared/lifecycle-stages.ts'
import { bindJsonb } from '../../../shared/record/jsonb-sql.ts'
import { newRecordId } from '../../../shared/record/schema.ts'
import { bindTenant } from '../../../shared/record/tenant.ts'
import { recordIso } from '../../../shared/record-timestamp.ts'
import { recordPool } from './record-pool.ts'
import { allocateRecordSequence, FLOW_NUMBER_SEQUENCE } from './record-sequence.ts'

export const LIFECYCLE_LEASE_MAX_SECONDS = 900

const nullableIso = (value: unknown) => (value == null ? null : recordIso(value))
const changeRow = (value: Record<string, unknown>): LifecycleChangeRecord => ({
  id: String(value.id),
  projectId: String(value.project_id),
  taskKey: value.task_key == null ? null : String(value.task_key),
  number: value.number == null ? null : Number(value.number),
  kind: (value.kind ?? null) as LifecycleChangeRecord['kind'],
  currentAt: nullableIso(value.current_at),
  attempt: Number(value.attempt),
  mode: String(value.mode),
  currentStage:
    value.current_stage == null ? null : (String(value.current_stage) as LifecycleStage),
  outcome:
    value.outcome == null ? null : (String(value.outcome) as LifecycleChangeRecord['outcome']),
  ownerSession: value.owner_session == null ? null : String(value.owner_session),
  ownerMachine: value.owner_machine == null ? null : String(value.owner_machine),
  leaseUntil: nullableIso(value.lease_until),
  epoch: Number(value.epoch),
  createdAt: recordIso(value.created_at),
  updatedAt: recordIso(value.updated_at),
})

const attemptRow = (value: Record<string, unknown>): LifecycleAttemptRecord => ({
  id: String(value.id),
  changeId: String(value.change_id),
  stage: String(value.stage) as LifecycleStage,
  step: value.step == null ? null : String(value.step),
  attempt: Number(value.attempt),
  status: String(value.status) as LifecycleStageStatus,
  epoch: Number(value.epoch),
  outputs: value.outputs,
  error: value.error == null ? null : String(value.error),
  remedy: value.remedy == null ? null : String(value.remedy),
  idempotencyKey: value.idempotency_key == null ? null : String(value.idempotency_key),
  waitName: value.wait_name == null ? null : String(value.wait_name),
  waitPayload: value.wait_payload ?? null,
  startedAt: nullableIso(value.started_at),
  endedAt: nullableIso(value.ended_at),
  createdAt: recordIso(value.created_at),
  updatedAt: recordIso(value.updated_at),
})

const resourceRow = (value: Record<string, unknown>): LifecycleResourceRecord => ({
  id: String(value.id),
  changeId: String(value.change_id),
  parentId: value.parent_id == null ? null : String(value.parent_id),
  name: value.name == null ? null : String(value.name),
  machine: String(value.machine),
  kind: String(value.kind) as LifecycleResourceRecord['kind'],
  path: value.path == null ? null : String(value.path),
  branch: value.branch == null ? null : String(value.branch),
  desired: String(value.desired) as LifecycleResourceRecord['desired'],
  observed: String(value.observed) as LifecycleResourceRecord['observed'],
  observedAt: nullableIso(value.observed_at),
  epoch: Number(value.epoch),
  undo: value.undo ?? null,
  createdAt: recordIso(value.created_at),
  updatedAt: recordIso(value.updated_at),
})

const claimRow = (value: Record<string, unknown>): LifecycleClaimRecord => ({
  id: String(value.id),
  resourceId: String(value.resource_id),
  holderKind: String(value.holder_kind) as LifecycleClaimRecord['holderKind'],
  holderId: String(value.holder_id),
  machine: String(value.machine),
  liveUntil: nullableIso(value.live_until),
  createdAt: recordIso(value.created_at),
  clearedAt: nullableIso(value.cleared_at),
})

export type LifecycleResourceWriteResult =
  | { kind: 'ok'; resource: LifecycleResourceRecord }
  | { kind: 'not-found' }
  | { kind: 'fenced' }
  | { kind: 'wrong-machine' }
  | { kind: 'conflict' }
  | { kind: 'closed' }

async function tenant<T>(input: LifecycleTenant, operation: (tx: SQL) => Promise<T>): Promise<T> {
  return recordPool(input.url).begin(async (tx) => {
    await bindTenant(tx, input)
    return operation(tx)
  })
}

async function lockTaskRound(tx: SQL, projectId: string, taskKey: string): Promise<void> {
  const lockKey = JSON.stringify(['lifecycle-round', projectId, taskKey])
  await tx`SELECT pg_advisory_xact_lock(hashtextextended(${lockKey}, 0))`
}

export async function openLifecycleFlow(
  input: LifecycleTenant & LifecycleFlowOpen,
): Promise<LifecycleChangeRecord> {
  return tenant(input, async (tx) => {
    const number = await allocateRecordSequence(
      tx,
      input.spaceId,
      input.projectId,
      FLOW_NUMBER_SEQUENCE,
    )
    const rows = await tx`
      INSERT INTO lifecycle_change
        (id,space_id,project_id,number,attempt,mode,current_stage,owner_session,
         owner_machine,lease_until,epoch,current_at)
      VALUES (${newRecordId()}::uuid,${input.spaceId}::uuid,${input.projectId}::uuid,${number},
        1,'default','explore',${input.session},${input.machine},
        clock_timestamp()+make_interval(secs => ${LIFECYCLE_LEASE_MAX_SECONDS}),1,clock_timestamp())
      RETURNING *
    `
    return changeRow(rows[0] as Record<string, unknown>)
  })
}

async function lockFlowForHolder(tx: SQL, input: LifecycleFlowFence & LifecycleTenant) {
  const rows = await tx`
    SELECT id,project_id,task_key,current_stage FROM lifecycle_change
    WHERE id=${input.id}::uuid AND space_id=${input.spaceId}::uuid
      AND owner_session=${input.session} AND epoch=${input.epoch}
      AND number IS NOT NULL AND outcome IS NULL
    FOR UPDATE
  `
  return rows[0]
}

async function openTaskFlowNumber(tx: SQL, projectId: string, taskKey: string) {
  const [row] = await tx`
    SELECT number FROM lifecycle_change WHERE project_id=${projectId}::uuid
      AND task_key=${taskKey} AND number IS NOT NULL AND outcome IS NULL
  `
  return row ? Number(row.number) : null
}

export async function assignLifecycleFlow(
  input: LifecycleTenant & LifecycleFlowAssign,
): Promise<LifecycleFlowResult> {
  return tenant(input, async (tx) => {
    const change = await lockFlowForHolder(tx, input)
    if (!change || change.task_key !== null || change.current_stage !== 'explore')
      return { kind: 'fenced' }
    const projectId = String(change.project_id)
    await lockTaskRound(tx, projectId, input.taskKey)
    const [{ live }] = await tx`
      SELECT lease_until >= clock_timestamp() AS live FROM lifecycle_change WHERE id=${input.id}::uuid
    `
    if (!live) return { kind: 'fenced' }
    const number = await openTaskFlowNumber(tx, projectId, input.taskKey)
    if (number !== null) return { kind: 'task-has-flow', number }
    const rows = await tx`
      UPDATE lifecycle_change SET task_key=${input.taskKey}, kind=${input.kind}, current_stage='open',
        attempt=(SELECT COALESCE(MAX(attempt),0)+1 FROM lifecycle_change
                 WHERE project_id=${projectId}::uuid AND task_key=${input.taskKey}),
        updated_at=now()
      WHERE id=${input.id}::uuid AND lease_until >= clock_timestamp() RETURNING *
    `
    return rows[0] ? { kind: 'ok', change: changeRow(rows[0]) } : { kind: 'fenced' }
  })
}

export async function makeLifecycleFlowCurrent(
  input: LifecycleTenant & LifecycleFlowFence,
): Promise<Exclude<LifecycleFlowResult, { kind: 'task-has-flow' }>> {
  return tenant(input, async (tx) => {
    if (!(await lockFlowForHolder(tx, input))) return { kind: 'fenced' }
    const rows = await tx`
      UPDATE lifecycle_change SET current_at=clock_timestamp(), updated_at=now()
      WHERE id=${input.id}::uuid AND lease_until >= clock_timestamp() RETURNING *
    `
    return rows[0] ? { kind: 'ok', change: changeRow(rows[0]) } : { kind: 'fenced' }
  })
}

export async function openLifecycleChange(
  input: LifecycleTenant & { projectId: string; taskKey: string; mode: string },
): Promise<LifecycleChangeOpenResult> {
  return tenant(input, async (tx) => {
    await lockTaskRound(tx, input.projectId, input.taskKey)
    const number = await openTaskFlowNumber(tx, input.projectId, input.taskKey)
    if (number !== null) return { kind: 'task-has-flow', number }
    const rows = await tx`
      INSERT INTO lifecycle_change
        (id,space_id,project_id,task_key,attempt,mode,created_at,updated_at)
      SELECT ${newRecordId()}::uuid,${input.spaceId}::uuid,${input.projectId}::uuid,
        ${input.taskKey},COALESCE(MAX(attempt),0)+1,${input.mode},now(),now()
      FROM lifecycle_change
      WHERE space_id=${input.spaceId}::uuid AND project_id=${input.projectId}::uuid
        AND task_key=${input.taskKey}
      RETURNING *
    `
    return { kind: 'ok', change: changeRow(rows[0] as Record<string, unknown>) }
  })
}

export async function listLifecycleChanges(
  input: LifecycleTenant & {
    projectId: string
    taskKey?: string | null
    after?: string | null
    open?: boolean
    failedAfterLand?: boolean
    limit: number
  },
): Promise<LifecycleChangeRecord[]> {
  return tenant(input, async (tx) => {
    const rows = await tx`
      SELECT * FROM lifecycle_change
      WHERE space_id=${input.spaceId}::uuid AND project_id=${input.projectId}::uuid
        AND (${input.taskKey ?? null}::text IS NULL OR task_key=${input.taskKey ?? null})
        AND (${input.after ?? null}::uuid IS NULL OR id>${input.after ?? null}::uuid)
        AND (${input.open ?? false}=false OR outcome IS NULL)
        AND (${input.failedAfterLand ?? false}=false OR EXISTS (
          SELECT 1 FROM lifecycle_stage_attempt latest
          WHERE latest.change_id=lifecycle_change.id
            AND latest.stage=ANY(${FORWARD_LIFECYCLE_STAGES})
            AND latest.attempt=(SELECT MAX(candidate.attempt) FROM lifecycle_stage_attempt candidate
              WHERE candidate.change_id=latest.change_id AND candidate.stage=latest.stage)
            AND latest.status='failed'
        ))
      ORDER BY id LIMIT ${input.limit + 1}
    `
    return rows.map((row: Record<string, unknown>) => changeRow(row))
  })
}

export async function listLifecycleStageFailures(
  input: LifecycleTenant & { projectId: string; since: string },
): Promise<LifecycleStageFailureCount[]> {
  return tenant(input, async (tx) => {
    const rows = await tx`
      SELECT stage,count(*)::integer AS failed FROM lifecycle_stage_attempt
      WHERE space_id=${input.spaceId}::uuid AND project_id=${input.projectId}::uuid
        AND status='failed' AND updated_at>=${input.since}::timestamptz
      GROUP BY stage ORDER BY stage
    `
    return rows.map((row: Record<string, unknown>) => ({
      stage: String(row.stage) as LifecycleStage,
      failed: Number(row.failed),
    }))
  })
}

export async function getLifecycleChange(
  input: LifecycleTenant & { id: string },
): Promise<LifecycleChangeRecord | null> {
  return tenant(input, async (tx) => {
    const rows = await tx`
      SELECT * FROM lifecycle_change
      WHERE space_id=${input.spaceId}::uuid AND id=${input.id}::uuid
    `
    return rows[0] ? changeRow(rows[0] as Record<string, unknown>) : null
  })
}

export async function closeLifecycleChange(
  input: LifecycleTenant & LifecycleCloseWrite & { id: string },
): Promise<LifecycleCloseResult> {
  return tenant(input, async (tx) => {
    const [change] = await tx`
      SELECT task_key, outcome, owner_session, epoch, lease_until >= clock_timestamp() AS live
      FROM lifecycle_change
      WHERE space_id=${input.spaceId}::uuid AND id=${input.id}::uuid
      FOR UPDATE
    `
    if (!change) return { kind: 'not-found' }
    const taskKey = change.task_key == null ? input.id : String(change.task_key)
    if (change.outcome !== null)
      return change.outcome === input.outcome
        ? { kind: 'ok' }
        : { kind: 'different-outcome', taskKey, outcome: change.outcome }
    if (
      change.owner_session !== input.session ||
      Number(change.epoch) !== input.epoch ||
      !change.live
    )
      return { kind: 'fenced', taskKey }

    // Read after locking so a resource committed while the lock was awaited is visible.
    const resources = await tx`
      SELECT id, kind, COALESCE(path, name, branch, id::text) AS label
      FROM lifecycle_resource WHERE change_id=${input.id}::uuid
        AND (observed <> 'absent' OR observed_at IS NULL)
      ORDER BY id
    `
    if (resources.length)
      return {
        kind: 'resources-left',
        taskKey,
        resources: resources.map((row: Record<string, unknown>) => `${row.kind} ${row.label}`),
      }
    const updated = await tx`
      UPDATE lifecycle_change
      SET outcome=${input.outcome}, owner_session=NULL, owner_machine=NULL, lease_until=NULL, updated_at=now()
      WHERE id=${input.id}::uuid AND lease_until >= clock_timestamp()
      RETURNING id
    `
    return updated.length ? { kind: 'ok' } : { kind: 'fenced', taskKey }
  })
}

export async function listLifecycleAttempts(
  input: LifecycleTenant & { changeId: string; after?: string | null; limit: number },
): Promise<LifecycleAttemptRecord[]> {
  return tenant(input, async (tx) => {
    const rows = await tx`
      SELECT a.* FROM lifecycle_stage_attempt a
      JOIN lifecycle_change c ON c.id=a.change_id
      WHERE c.space_id=${input.spaceId}::uuid AND a.change_id=${input.changeId}::uuid
        AND (${input.after ?? null}::uuid IS NULL OR a.id>${input.after ?? null}::uuid)
      ORDER BY a.id LIMIT ${input.limit + 1}
    `
    return rows.map((row: Record<string, unknown>) => attemptRow(row))
  })
}

export async function listLifecycleResources(
  input: LifecycleTenant & { changeId: string; after?: string | null; limit: number },
): Promise<LifecycleResourceRecord[]> {
  return tenant(input, async (tx) => {
    const rows = await tx`
      SELECT r.* FROM lifecycle_resource r
      JOIN lifecycle_change c ON c.id=r.change_id
      WHERE c.space_id=${input.spaceId}::uuid AND r.change_id=${input.changeId}::uuid
        AND (${input.after ?? null}::uuid IS NULL OR r.id>${input.after ?? null}::uuid)
      ORDER BY r.id LIMIT ${input.limit + 1}
    `
    return rows.map((row: Record<string, unknown>) => resourceRow(row))
  })
}

export async function listLifecycleClaims(
  input: LifecycleTenant & { resourceId: string; after?: string | null; limit: number },
): Promise<LifecycleClaimRecord[]> {
  return tenant(input, async (tx) => {
    const rows = await tx`
      SELECT claim.* FROM lifecycle_claim claim
      JOIN lifecycle_resource resource ON resource.id=claim.resource_id
      WHERE resource.space_id=${input.spaceId}::uuid
        AND claim.resource_id=${input.resourceId}::uuid AND claim.cleared_at IS NULL
        AND (${input.after ?? null}::uuid IS NULL OR claim.id>${input.after ?? null}::uuid)
      ORDER BY claim.id LIMIT ${input.limit + 1}
    `
    return rows.map((row: Record<string, unknown>) => claimRow(row))
  })
}

export type LifecycleClaimWriteResult =
  | { kind: 'ok'; claim: LifecycleClaimRecord }
  | { kind: 'not-found'; changeId: null; machine: null }
  | { kind: 'wrong-machine'; changeId: string; machine: string }

export async function takeLifecycleClaim(
  input: LifecycleTenant & LifecycleClaimTake,
): Promise<LifecycleClaimWriteResult> {
  return tenant(input, async (tx) => {
    const resources = await tx`
      SELECT * FROM lifecycle_resource
      WHERE id=${input.resourceId}::uuid AND space_id=${input.spaceId}::uuid
    `
    if (!resources[0]) return { kind: 'not-found', changeId: null, machine: null }
    if (String(resources[0].machine) !== input.machine)
      return {
        kind: 'wrong-machine',
        changeId: String(resources[0].change_id),
        machine: String(resources[0].machine),
      }
    const rows = await tx`
      INSERT INTO lifecycle_claim
        (id,space_id,project_id,resource_id,holder_kind,holder_id,machine,live_until,created_at)
      VALUES (${newRecordId()}::uuid,${input.spaceId}::uuid,${String(resources[0].project_id)}::uuid,
        ${input.resourceId}::uuid,${input.holderKind},${input.holderId},${input.machine},
        ${input.liveUntil ?? null}::timestamptz,now())
      ON CONFLICT (resource_id,holder_kind,holder_id) WHERE cleared_at IS NULL
      DO UPDATE SET live_until=COALESCE(EXCLUDED.live_until,lifecycle_claim.live_until)
      RETURNING *
    `
    return { kind: 'ok', claim: claimRow(rows[0] as Record<string, unknown>) }
  })
}

export async function clearLifecycleClaim(
  input: LifecycleTenant & LifecycleClaimClear,
): Promise<LifecycleClaimWriteResult> {
  return tenant(input, async (tx) => {
    const current = await tx`
      SELECT claim.*,resource.change_id resource_change_id,resource.machine resource_machine
      FROM lifecycle_claim claim
      JOIN lifecycle_resource resource ON resource.id=claim.resource_id
      WHERE claim.id=${input.id}::uuid AND resource.space_id=${input.spaceId}::uuid
    `
    if (!current[0]) return { kind: 'not-found', changeId: null, machine: null }
    if (String(current[0].machine) !== input.machine)
      return {
        kind: 'wrong-machine',
        changeId: String(current[0].resource_change_id),
        machine: String(current[0].resource_machine),
      }
    const rows = await tx`
      UPDATE lifecycle_claim SET cleared_at=COALESCE(cleared_at,now())
      WHERE id=${input.id}::uuid RETURNING *
    `
    return { kind: 'ok', claim: claimRow(rows[0] as Record<string, unknown>) }
  })
}

export async function writeLifecycleResourceIntent(
  input: LifecycleTenant & LifecycleResourceIntentWrite,
): Promise<LifecycleResourceWriteResult> {
  return tenant(input, async (tx) => {
    const valid = await tx`
      SELECT outcome FROM lifecycle_change
      WHERE id=${input.changeId}::uuid AND epoch=${input.epoch}
        AND owner_session=${input.session} AND lease_until >= now()
      FOR SHARE
    `
    if (!valid[0]) return { kind: 'fenced' }
    if (valid[0].outcome !== null && input.desired !== 'released') return { kind: 'closed' }
    const existing = await tx`
      SELECT * FROM lifecycle_resource
      WHERE change_id=${input.changeId}::uuid AND kind=${input.kind}
        AND parent_id IS NOT DISTINCT FROM ${input.parentId ?? null}::uuid
        AND name IS NOT DISTINCT FROM ${input.name ?? null}::text
        AND path IS NOT DISTINCT FROM ${input.path ?? null}::text
      ORDER BY id LIMIT 1
    `
    if (existing[0]) return { kind: 'ok', resource: resourceRow(existing[0]) }
    const rows = await tx`
      INSERT INTO lifecycle_resource
        (id,space_id,project_id,change_id,parent_id,name,machine,kind,path,branch,desired,observed,
         epoch,undo,created_at,updated_at)
      SELECT ${newRecordId()}::uuid,c.space_id,c.project_id,c.id,
        ${input.parentId ?? null}::uuid,${input.name ?? null},${input.machine},${input.kind},${input.path ?? null},
        ${input.branch ?? null},${input.desired},${input.observed},${input.epoch},
        ${bindJsonb(tx, input.undo ?? null)},now(),now()
      FROM lifecycle_change c
      WHERE c.id=${input.changeId}::uuid AND c.epoch=${input.epoch}
        AND c.owner_session=${input.session} AND c.lease_until >= now()
      ON CONFLICT DO NOTHING
      RETURNING *
    `
    if (rows[0]) return { kind: 'ok', resource: resourceRow(rows[0]) }
    const raced = await tx`
      SELECT * FROM lifecycle_resource
      WHERE change_id=${input.changeId}::uuid AND kind=${input.kind}
        AND parent_id IS NOT DISTINCT FROM ${input.parentId ?? null}::uuid
        AND name IS NOT DISTINCT FROM ${input.name ?? null}::text
        AND path IS NOT DISTINCT FROM ${input.path ?? null}::text
      ORDER BY id LIMIT 1
    `
    return raced[0] ? { kind: 'ok', resource: resourceRow(raced[0]) } : { kind: 'conflict' }
  })
}

export async function writeLifecycleResourceObservation(
  input: LifecycleTenant & LifecycleResourceObservationWrite,
): Promise<LifecycleResourceWriteResult> {
  return tenant(input, async (tx) => {
    const current = await tx`
      SELECT r.* FROM lifecycle_resource r
      JOIN lifecycle_change c ON c.id=r.change_id
      WHERE r.id=${input.id}::uuid AND c.space_id=${input.spaceId}::uuid
      FOR SHARE OF c
    `
    if (!current[0]) return { kind: 'not-found' }
    if (String(current[0].machine) !== input.machine) return { kind: 'wrong-machine' }
    const rows = await tx`
      UPDATE lifecycle_resource r
      SET observed=${input.observed},desired=COALESCE(${input.desired ?? null},r.desired),
        undo=CASE WHEN ${input.undo === undefined} THEN r.undo ELSE ${bindJsonb(tx, input.undo ?? null)} END,
        observed_at=now(),epoch=${input.epoch},updated_at=now()
      FROM lifecycle_change c
      WHERE r.id=${input.id}::uuid AND r.change_id=c.id AND c.epoch=${input.epoch}
        AND c.owner_session=${input.session} AND c.lease_until >= now()
      RETURNING r.*
    `
    return rows[0] ? { kind: 'ok', resource: resourceRow(rows[0]) } : { kind: 'fenced' }
  })
}

export async function takeLifecycleLease(
  input: LifecycleTenant & { id: string; session: string; machine: string; ttlSeconds: number },
): Promise<Pick<LifecycleChangeRecord, 'epoch' | 'leaseUntil'> | null> {
  const ttl = input.ttlSeconds
  return tenant(input, async (tx) => {
    const rows = await tx`
      UPDATE lifecycle_change
      SET current_at=CASE WHEN owner_session=${input.session} THEN current_at ELSE NULL END,
        owner_session=${input.session},owner_machine=${input.machine},
        lease_until=now()+make_interval(secs => ${ttl}),epoch=epoch+1,updated_at=now()
      WHERE id=${input.id}::uuid
        AND (owner_session IS NULL OR lease_until < now() OR owner_session=${input.session})
      RETURNING epoch,lease_until
    `
    const row = rows[0]
    return row ? { epoch: Number(row.epoch), leaseUntil: recordIso(row.lease_until) } : null
  })
}

export async function renewLifecycleLease(
  input: LifecycleTenant & { id: string; session: string; epoch: number; ttlSeconds: number },
): Promise<string | null> {
  const ttl = input.ttlSeconds
  return tenant(input, async (tx) => {
    const rows = await tx`
      UPDATE lifecycle_change SET lease_until=now()+make_interval(secs => ${ttl}),updated_at=now()
      WHERE id=${input.id}::uuid AND owner_session=${input.session} AND epoch=${input.epoch}
        AND lease_until >= now()
      RETURNING lease_until
    `
    return rows[0] ? recordIso(rows[0].lease_until) : null
  })
}

export async function releaseLifecycleLease(
  input: LifecycleTenant & { id: string; session: string; epoch: number },
): Promise<boolean> {
  return tenant(input, async (tx) => {
    const rows = await tx`
      UPDATE lifecycle_change
      SET owner_session=NULL,owner_machine=NULL,lease_until=NULL,updated_at=now()
      WHERE id=${input.id}::uuid AND owner_session=${input.session} AND epoch=${input.epoch}
      RETURNING id
    `
    return rows.length === 1
  })
}

export class LifecycleAttemptTaskRequiredError extends Error {}

async function advanceLifecycleStage(tx: SQL, changeId: string, stage: LifecycleStage) {
  await tx`
    UPDATE lifecycle_change SET current_stage=${stage},updated_at=now()
    WHERE id=${changeId}::uuid AND (current_stage IS NULL OR
      array_position(${tx.array([...LIFECYCLE_STAGES], 'text')},current_stage) < ${LIFECYCLE_STAGES.indexOf(stage) + 1})
  `
}

async function lockAttemptWriter(tx: SQL, input: LifecycleAttemptWrite): Promise<boolean> {
  const changes = await tx`
      SELECT task_key FROM lifecycle_change WHERE id=${input.changeId}::uuid
        AND epoch=${input.epoch} AND owner_session=${input.session}
      FOR UPDATE
    `
  if (!changes[0]) return false
  const [{ live }] = await tx`
      SELECT lease_until >= clock_timestamp() AS live FROM lifecycle_change WHERE id=${input.changeId}::uuid
    `
  if (!live) return false
  if (changes[0].task_key === null && input.stage !== 'explore')
    throw new LifecycleAttemptTaskRequiredError()
  return true
}

export async function writeLifecycleAttempt(
  input: LifecycleTenant & LifecycleAttemptWrite,
): Promise<LifecycleAttemptRecord | null> {
  return tenant(input, async (tx) => {
    if (!(await lockAttemptWriter(tx, input))) return null
    const existing = await tx`
      SELECT * FROM lifecycle_stage_attempt
      WHERE change_id=${input.changeId}::uuid AND stage=${input.stage} AND attempt=${input.attempt}
    `
    if (!existing[0]) {
      const rows = await tx`
        INSERT INTO lifecycle_stage_attempt
          (id,space_id,project_id,change_id,stage,step,attempt,status,epoch,outputs,error,remedy,
           idempotency_key,wait_name,wait_payload,started_at,ended_at,created_at,updated_at)
        SELECT ${newRecordId()}::uuid,c.space_id,c.project_id,c.id,${input.stage},${input.step ?? null},${input.attempt},
          ${input.status},${input.epoch},${bindJsonb(tx, input.outputs ?? [])},
          ${input.error ?? null},${input.remedy ?? null},${input.idempotencyKey ?? null},
          ${input.waitName ?? null},${bindJsonb(tx, input.waitPayload ?? null)},
          ${input.startedAt ?? null}::timestamptz,${input.endedAt ?? null}::timestamptz,now(),now()
        FROM lifecycle_change c
        WHERE c.id=${input.changeId}::uuid AND c.epoch=${input.epoch}
          AND c.owner_session=${input.session} AND c.lease_until >= clock_timestamp()
        RETURNING *
      `
      if (rows[0]) await advanceLifecycleStage(tx, input.changeId, input.stage)
      return rows[0] ? attemptRow(rows[0] as Record<string, unknown>) : null
    }
    const current = attemptRow(existing[0] as Record<string, unknown>)
    if (!attemptTransitionAllowed(current.status, input.status)) return null
    const rows = await tx`
      UPDATE lifecycle_stage_attempt a
      SET status=${input.status},step=${input.step === undefined ? current.step : input.step},epoch=${input.epoch},
        outputs=${bindJsonb(tx, input.outputs ?? current.outputs)},
        error=${input.error === undefined ? current.error : input.error},
        remedy=${input.remedy === undefined ? current.remedy : input.remedy},
        idempotency_key=${input.idempotencyKey ?? current.idempotencyKey},
        wait_name=${input.waitName === undefined ? current.waitName : input.waitName},
        wait_payload=${bindJsonb(
          tx,
          input.waitPayload === undefined ? current.waitPayload : input.waitPayload,
        )},
        started_at=${input.startedAt ?? current.startedAt}::timestamptz,
        ended_at=${input.endedAt === undefined ? current.endedAt : input.endedAt}::timestamptz,
        updated_at=now()
      FROM lifecycle_change c
      WHERE a.change_id=c.id AND a.id=${current.id}::uuid AND a.status=${current.status}
        AND c.id=${input.changeId}::uuid AND c.epoch=${input.epoch}
        AND c.owner_session=${input.session} AND c.lease_until >= clock_timestamp()
      RETURNING a.*
    `
    if (rows[0]) await advanceLifecycleStage(tx, input.changeId, input.stage)
    return rows[0] ? attemptRow(rows[0] as Record<string, unknown>) : null
  })
}
