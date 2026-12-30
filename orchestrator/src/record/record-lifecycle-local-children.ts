// concern: local lifecycle children
/** Writes stage attempts, resources and claims under their lifecycle authorization rules. */
import type { Database, SQLQueryBindings } from 'bun:sqlite'
import { PLATFORM_NAME, PLATFORM_SLUG } from '../../../shared/brand.ts'
import {
  attemptTransitionAllowed,
  lifecycleAttemptHasRequiredTask,
} from '../../../shared/lifecycle-contract.ts'
import { LIFECYCLE_STAGES } from '../../../shared/lifecycle-stages.ts'
import { newRecordId } from '../../../shared/record-id.ts'
import type { RecordLifecycleClient } from './record-api-client-lifecycle.ts'
import {
  localLifecycleChange,
  localLifecycleFenced,
  localLifecycleRefusal,
  showLocalLifecycleChange as show,
  writeLocalLifecycle,
} from './record-lifecycle-local-support.ts'
import { attemptRow, claimRow, resourceRow } from './record-lifecycle-rows.ts'

type ChildWrites = Pick<
  RecordLifecycleClient,
  | 'writeLifecycleAttempt'
  | 'writeLifecycleResourceIntent'
  | 'writeLifecycleResourceObservation'
  | 'takeLifecycleClaim'
  | 'clearLifecycleClaim'
>

function resourceRefusal(
  kind: 'not-found' | 'wrong-machine' | 'closed' | 'fenced' | 'conflict',
  selector = '<task-key>',
): never {
  const error = {
    'not-found': 'lifecycle resource is not visible in this space',
    'wrong-machine': 'lifecycle resource observation belongs to another machine',
    closed: 'lifecycle change is closed and cannot take a wanted resource',
    fenced: 'lifecycle resource write lost its lease',
    conflict: 'lifecycle resource identity conflicts with the recorded intent',
  }[kind]
  const remedy =
    kind === 'not-found'
      ? `resource is not visible in this space; re-read the owning change with ${PLATFORM_NAME} change show <task>`
      : show(selector)
  return localLifecycleRefusal(
    error,
    remedy,
    `lifecycle_resource_${kind.replace('-', '_')}`,
    kind === 'not-found' ? 404 : 409,
  )
}

function assertClaimMachine(row: { machine: string; change_id: string } | null, machine: string) {
  if (!row)
    return localLifecycleRefusal(
      'lifecycle claim or resource is not visible in this space',
      `${PLATFORM_SLUG} change reconcile <change id>`,
      'lifecycle_claim_not_found',
      404,
    )
  if (row.machine !== machine)
    return localLifecycleRefusal(
      'lifecycle claim belongs to another machine',
      `run ${PLATFORM_SLUG} change reconcile ${row.change_id} on ${row.machine}`,
      'lifecycle_claim_wrong_machine',
    )
}

const defined = <T>(value: T | undefined, fallback: T) => (value === undefined ? fallback : value)
const dbJson = (value: unknown) => (value == null ? null : JSON.stringify(value))

export function localLifecycleChildWrites(database: Database): ChildWrites {
  return {
    ...localAttemptWrites(database),
    ...localResourceWrites(database),
    ...localClaimWrites(database),
  }
}

function localAttemptWrites(database: Database): Pick<ChildWrites, 'writeLifecycleAttempt'> {
  const change = (id: string) => localLifecycleChange(database, id)
  const write = <T extends object>(operation: (now: string) => T) =>
    writeLocalLifecycle(database, operation)
  return {
    async writeLifecycleAttempt(id, input) {
      return write((now) => {
        const parent = change(id)
        if (
          !parent ||
          parent.ownerSession !== input.session ||
          parent.epoch !== input.epoch ||
          parent.leaseUntil === null ||
          parent.leaseUntil < now
        )
          return localLifecycleFenced(parent)
        if (!lifecycleAttemptHasRequiredTask(parent.taskKey, input.stage))
          return localLifecycleRefusal(
            'a task key is required after explore',
            show(id),
            'lifecycle_task_required',
          )
        const existing = database
          .query<Record<string, unknown>, SQLQueryBindings[]>(
            `SELECT * FROM lifecycle_stage_attempt WHERE change_id=? AND stage=? AND attempt=?`,
          )
          .get(id, input.stage, input.attempt)
        const current = existing ? attemptRow(existing, true) : null
        if (current && !attemptTransitionAllowed(current.status, input.status))
          return localLifecycleFenced(parent)
        const saved = database
          .query<Record<string, unknown>, SQLQueryBindings[]>(`
          INSERT INTO lifecycle_stage_attempt
            (id,project_id,change_id,stage,step,attempt,status,epoch,outputs,error,remedy,idempotency_key,
            wait_name,wait_payload,started_at,ended_at,created_at,updated_at)
          VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)
          ON CONFLICT(change_id,stage,attempt) DO UPDATE SET
            step=excluded.step,status=excluded.status,epoch=excluded.epoch,outputs=excluded.outputs,error=excluded.error,
            remedy=excluded.remedy,idempotency_key=excluded.idempotency_key,wait_name=excluded.wait_name,
            wait_payload=excluded.wait_payload,started_at=excluded.started_at,ended_at=excluded.ended_at,updated_at=excluded.updated_at
          RETURNING *
        `)
          .get(
            current?.id ?? newRecordId(),
            parent.projectId,
            id,
            input.stage,
            defined(input.step, current?.step ?? null),
            input.attempt,
            input.status,
            input.epoch,
            JSON.stringify(input.outputs ?? current?.outputs ?? []),
            defined(input.error, current?.error ?? null),
            defined(input.remedy, current?.remedy ?? null),
            input.idempotencyKey ?? current?.idempotencyKey ?? null,
            defined(input.waitName, current?.waitName ?? null),
            dbJson(defined(input.waitPayload, current?.waitPayload)),
            input.startedAt ?? current?.startedAt ?? null,
            defined(input.endedAt, current?.endedAt ?? null),
            current?.createdAt ?? now,
            now,
          )
        if (
          parent.currentStage === null ||
          LIFECYCLE_STAGES.indexOf(parent.currentStage) < LIFECYCLE_STAGES.indexOf(input.stage)
        )
          database
            .query('UPDATE lifecycle_change SET current_stage=?,updated_at=? WHERE id=?')
            .run(input.stage, now, id)
        return attemptRow(saved!, true)
      })
    },
  }
}

function localResourceWrites(
  database: Database,
): Pick<ChildWrites, 'writeLifecycleResourceIntent' | 'writeLifecycleResourceObservation'> {
  const change = (id: string) => localLifecycleChange(database, id)
  const write = <T extends object>(operation: (now: string) => T) =>
    writeLocalLifecycle(database, operation)
  return {
    async writeLifecycleResourceIntent(id, input) {
      return write((now) => {
        const parent = change(id)
        const selector = parent?.taskKey ?? '<task-key>'
        if (
          !parent ||
          parent.ownerSession !== input.session ||
          parent.epoch !== input.epoch ||
          parent.leaseUntil === null ||
          parent.leaseUntil < now
        )
          return resourceRefusal('fenced', selector)
        if (parent.outcome !== null && input.desired !== 'released')
          return resourceRefusal('closed', selector)
        const existing = database
          .query<
            Record<string, unknown>,
            SQLQueryBindings[]
          >(`SELECT * FROM lifecycle_resource WHERE change_id=? AND kind=? AND parent_id IS ?
          AND name IS ? AND path IS ? ORDER BY id LIMIT 1`)
          .get(id, input.kind, input.parentId ?? null, input.name ?? null, input.path ?? null)
        if (existing) return resourceRow(existing, true)
        const saved = database
          .query<Record<string, unknown>, SQLQueryBindings[]>(`
          INSERT INTO lifecycle_resource (id,project_id,change_id,parent_id,name,machine,kind,path,
            branch,desired,observed,epoch,undo,created_at,updated_at)
          VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?) ON CONFLICT DO NOTHING RETURNING *
        `)
          .get(
            newRecordId(),
            parent.projectId,
            id,
            input.parentId ?? null,
            input.name ?? null,
            input.machine,
            input.kind,
            input.path ?? null,
            input.branch ?? null,
            input.desired,
            input.observed,
            input.epoch,
            dbJson(input.undo),
            now,
            now,
          )
        return saved ? resourceRow(saved, true) : resourceRefusal('conflict', selector)
      })
    },
    async writeLifecycleResourceObservation(id, input) {
      return write((now) => {
        const raw = database
          .query<Record<string, unknown>, SQLQueryBindings[]>(
            'SELECT * FROM lifecycle_resource WHERE id=?',
          )
          .get(id)
        if (!raw) return resourceRefusal('not-found')
        const current = resourceRow(raw, true)
        const parent = change(current.changeId)
        const selector = parent?.taskKey ?? '<task-key>'
        if (current.machine !== input.machine) return resourceRefusal('wrong-machine', selector)
        if (
          !parent ||
          parent.ownerSession !== input.session ||
          parent.epoch !== input.epoch ||
          parent.leaseUntil === null ||
          parent.leaseUntil < now
        )
          return resourceRefusal('fenced', selector)
        return resourceRow(
          database
            .query<Record<string, unknown>, SQLQueryBindings[]>(`
          UPDATE lifecycle_resource SET observed=?,desired=?,undo=?,observed_at=?,epoch=?,updated_at=? WHERE id=? RETURNING *
        `)
            .get(
              input.observed,
              input.desired ?? current.desired,
              dbJson(defined(input.undo, current.undo)),
              now,
              input.epoch,
              now,
              id,
            )!,
          true,
        )
      })
    },
  }
}

function localClaimWrites(
  database: Database,
): Pick<ChildWrites, 'takeLifecycleClaim' | 'clearLifecycleClaim'> {
  const write = <T extends object>(operation: (now: string) => T) =>
    writeLocalLifecycle(database, operation)
  return {
    async takeLifecycleClaim(id, input) {
      return write((now) => {
        const resource = database
          .query<{ machine: string; change_id: string; project_id: string }, [string]>(
            'SELECT machine,change_id,project_id FROM lifecycle_resource WHERE id=?',
          )
          .get(id)
        assertClaimMachine(resource, input.machine)
        return claimRow(
          database
            .query<Record<string, unknown>, SQLQueryBindings[]>(`
          INSERT INTO lifecycle_claim (id,project_id,resource_id,holder_kind,holder_id,machine,live_until,created_at)
          VALUES (?,?,?,?,?,?,?,?) ON CONFLICT(resource_id,holder_kind,holder_id) WHERE cleared_at IS NULL
          DO UPDATE SET live_until=COALESCE(excluded.live_until,lifecycle_claim.live_until) RETURNING *
        `)
            .get(
              newRecordId(),
              resource!.project_id,
              id,
              input.holderKind,
              input.holderId,
              input.machine,
              input.liveUntil ?? null,
              now,
            )!,
        )
      })
    },
    async clearLifecycleClaim(id, { machine }) {
      return write((now) => {
        const resource = database
          .query<{ machine: string; change_id: string }, [string]>(`
          SELECT resource.machine,resource.change_id FROM lifecycle_claim claim
          JOIN lifecycle_resource resource ON resource.id=claim.resource_id WHERE claim.id=?
        `)
          .get(id)
        assertClaimMachine(resource, machine)
        return claimRow(
          database
            .query<Record<string, unknown>, SQLQueryBindings[]>(
              'UPDATE lifecycle_claim SET cleared_at=COALESCE(cleared_at,?) WHERE id=? RETURNING *',
            )
            .get(now, id)!,
        )
      })
    },
  }
}
