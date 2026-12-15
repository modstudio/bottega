// concern: record-lifecycle
/** The only SQL adapter for hosted lifecycle changes and fenced stage attempts. */

import type { SQL } from 'bun'
import type { LifecycleStage, LifecycleStageStatus } from '../../../shared/lifecycle-stages.ts'
import { bindJsonb } from '../../../shared/record/jsonb-sql.ts'
import { newRecordId } from '../../../shared/record/schema.ts'
import { bindTenant, type TenantPrincipal } from '../../../shared/record/tenant.ts'
import { recordIso } from '../../../shared/record-timestamp.ts'
import { recordPool } from './record-pool.ts'

export const LIFECYCLE_LEASE_MAX_SECONDS = 900

export type LifecycleTenant = { url: string } & TenantPrincipal
export type LifecycleChangeRecord = {
  id: string
  projectId: string
  taskKey: string
  attempt: number
  mode: string
  currentStage: LifecycleStage | null
  outcome: 'done' | 'abandoned' | 'landed-stage-failed' | null
  ownerSession: string | null
  ownerMachine: string | null
  leaseUntil: string | null
  epoch: number
  createdAt: string
  updatedAt: string
}

export type LifecycleAttemptRecord = {
  id: string
  changeId: string
  stage: LifecycleStage
  attempt: number
  status: LifecycleStageStatus
  epoch: number
  outputs: unknown
  error: string | null
  remedy: string | null
  idempotencyKey: string | null
  waitName: string | null
  waitPayload: unknown
  startedAt: string | null
  endedAt: string | null
  createdAt: string
  updatedAt: string
}

const nullableIso = (value: unknown) => (value == null ? null : recordIso(value))
const changeRow = (value: Record<string, unknown>): LifecycleChangeRecord => ({
  id: String(value.id),
  projectId: String(value.project_id),
  taskKey: String(value.task_key),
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

async function tenant<T>(input: LifecycleTenant, operation: (tx: SQL) => Promise<T>): Promise<T> {
  return recordPool(input.url).begin(async (tx) => {
    await bindTenant(tx, input)
    return operation(tx)
  })
}

function leaseSeconds(value: number): number {
  if (!Number.isInteger(value) || value < 1 || value > LIFECYCLE_LEASE_MAX_SECONDS)
    throw new RangeError(
      `lifecycle lease TTL must be an integer from 1 to ${LIFECYCLE_LEASE_MAX_SECONDS} seconds`,
    )
  return value
}

export function attemptTransitionAllowed(
  from: LifecycleStageStatus,
  to: LifecycleStageStatus,
): boolean {
  const allowed: Readonly<Record<LifecycleStageStatus, readonly LifecycleStageStatus[]>> = {
    pending: ['running', 'waiting', 'skipped'],
    running: ['waiting', 'done', 'failed'],
    waiting: ['running', 'failed'],
    done: ['compensated'],
    failed: ['compensated'],
    skipped: [],
    compensated: [],
  }
  return allowed[from].includes(to)
}

export async function openLifecycleChange(
  input: LifecycleTenant & { projectId: string; taskKey: string; mode: string },
): Promise<LifecycleChangeRecord> {
  return tenant(input, async (tx) => {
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
    return changeRow(rows[0] as Record<string, unknown>)
  })
}

export async function listLifecycleChanges(
  input: LifecycleTenant & {
    projectId: string
    taskKey?: string | null
    after?: string | null
    limit: number
  },
): Promise<LifecycleChangeRecord[]> {
  return tenant(input, async (tx) => {
    const rows = await tx`
      SELECT * FROM lifecycle_change
      WHERE space_id=${input.spaceId}::uuid AND project_id=${input.projectId}::uuid
        AND (${input.taskKey ?? null}::text IS NULL OR task_key=${input.taskKey ?? null})
        AND (${input.after ?? null}::uuid IS NULL OR id>${input.after ?? null}::uuid)
      ORDER BY id LIMIT ${input.limit}
    `
    return rows.map((row: Record<string, unknown>) => changeRow(row))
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

export async function listLifecycleAttempts(
  input: LifecycleTenant & { changeId: string; after?: string | null; limit: number },
): Promise<LifecycleAttemptRecord[]> {
  return tenant(input, async (tx) => {
    const rows = await tx`
      SELECT a.* FROM lifecycle_stage_attempt a
      JOIN lifecycle_change c ON c.id=a.change_id
      WHERE c.space_id=${input.spaceId}::uuid AND a.change_id=${input.changeId}::uuid
        AND (${input.after ?? null}::uuid IS NULL OR a.id>${input.after ?? null}::uuid)
      ORDER BY a.id LIMIT ${input.limit}
    `
    return rows.map((row: Record<string, unknown>) => attemptRow(row))
  })
}

export async function takeLifecycleLease(
  input: LifecycleTenant & { id: string; session: string; machine: string; ttlSeconds: number },
): Promise<Pick<LifecycleChangeRecord, 'epoch' | 'leaseUntil'> | null> {
  const ttl = leaseSeconds(input.ttlSeconds)
  return tenant(input, async (tx) => {
    const rows = await tx`
      UPDATE lifecycle_change
      SET owner_session=${input.session},owner_machine=${input.machine},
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
  const ttl = leaseSeconds(input.ttlSeconds)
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

export type LifecycleAttemptWrite = {
  changeId: string
  session: string
  epoch: number
  stage: LifecycleStage
  attempt: number
  status: LifecycleStageStatus
  outputs?: unknown
  error?: string | null
  remedy?: string | null
  idempotencyKey?: string | null
  waitName?: string | null
  waitPayload?: unknown
  startedAt?: string | null
  endedAt?: string | null
}

export async function writeLifecycleAttempt(
  input: LifecycleTenant & LifecycleAttemptWrite,
): Promise<LifecycleAttemptRecord | null> {
  return tenant(input, async (tx) => {
    const existing = await tx`
      SELECT * FROM lifecycle_stage_attempt
      WHERE change_id=${input.changeId}::uuid AND stage=${input.stage} AND attempt=${input.attempt}
    `
    if (!existing[0]) {
      const rows = await tx`
        INSERT INTO lifecycle_stage_attempt
          (id,space_id,project_id,change_id,stage,attempt,status,epoch,outputs,error,remedy,
           idempotency_key,wait_name,wait_payload,started_at,ended_at,created_at,updated_at)
        SELECT ${newRecordId()}::uuid,c.space_id,c.project_id,c.id,${input.stage},${input.attempt},
          ${input.status},${input.epoch},${bindJsonb(tx, input.outputs ?? [])},
          ${input.error ?? null},${input.remedy ?? null},${input.idempotencyKey ?? null},
          ${input.waitName ?? null},${bindJsonb(tx, input.waitPayload ?? null)},
          ${input.startedAt ?? null}::timestamptz,${input.endedAt ?? null}::timestamptz,now(),now()
        FROM lifecycle_change c
        WHERE c.id=${input.changeId}::uuid AND c.epoch=${input.epoch}
          AND c.owner_session=${input.session} AND c.lease_until >= now()
        RETURNING *
      `
      return rows[0] ? attemptRow(rows[0] as Record<string, unknown>) : null
    }
    const current = attemptRow(existing[0] as Record<string, unknown>)
    if (!attemptTransitionAllowed(current.status, input.status)) return null
    const rows = await tx`
      UPDATE lifecycle_stage_attempt a
      SET status=${input.status},epoch=${input.epoch},
        outputs=${bindJsonb(tx, input.outputs ?? current.outputs)},
        error=${input.error ?? null},remedy=${input.remedy ?? null},
        idempotency_key=${input.idempotencyKey ?? current.idempotencyKey},
        wait_name=${input.waitName ?? null},
        wait_payload=${bindJsonb(tx, input.waitPayload ?? null)},
        started_at=${input.startedAt ?? current.startedAt}::timestamptz,
        ended_at=${input.endedAt ?? null}::timestamptz,updated_at=now()
      FROM lifecycle_change c
      WHERE a.change_id=c.id AND a.id=${current.id}::uuid AND a.status=${current.status}
        AND c.id=${input.changeId}::uuid AND c.epoch=${input.epoch}
        AND c.owner_session=${input.session} AND c.lease_until >= now()
      RETURNING a.*
    `
    return rows[0] ? attemptRow(rows[0] as Record<string, unknown>) : null
  })
}
