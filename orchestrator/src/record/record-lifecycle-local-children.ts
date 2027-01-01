// concern: local lifecycle children
/** Writes stage attempts, resources and claims under their lifecycle authorization rules. */
import type { Database, SQLQueryBindings } from 'bun:sqlite'
import {
  attemptTransitionAllowed,
  flowTreeBranchRename,
  isTasklessFlowProvision,
  lifecycleAttemptHasRequiredTask,
  lifecycleStepNeedsMove,
} from '../../../shared/lifecycle-contract.ts'
import { furthestLifecycleStage } from '../../../shared/lifecycle-stages.ts'
import { newRecordId } from '../../../shared/record-id.ts'
import { nullableRecordIso } from '../../../shared/record-timestamp.ts'
import type { RecordLifecycleClient } from './record-api-client-lifecycle.ts'
import { missingChildResourceName, lifecycleInput as schema } from './record-lifecycle-input.ts'
import {
  localLifecycleChange,
  localLifecycleFlowChange,
  localLifecycleId,
  localLifecycleRefusal,
  parseLifecycleInput as parse,
  writeLocalLifecycle,
} from './record-lifecycle-local-support.ts'
import {
  lifecycleInvalid as invalid,
  lifecycleMoveRefusal,
  lifecycleRefusal as refusal,
} from './record-lifecycle-refusal.ts'
import { attemptRow, claimRow, resourceRow } from './record-lifecycle-rows.ts'

type ChildWrites = Pick<
  RecordLifecycleClient,
  | 'writeLifecycleAttempt'
  | 'writeLifecycleResourceIntent'
  | 'writeLifecycleResourceObservation'
  | 'takeLifecycleClaim'
  | 'clearLifecycleClaim'
>

function assertClaimMachine(
  row: { machine: string; change_id: string } | null,
  machine: string,
  holder = row?.machine,
) {
  if (!row)
    return localLifecycleRefusal(
      refusal.claim({ kind: 'not-found', changeId: null, machine: null }),
    )
  if (holder !== machine)
    return localLifecycleRefusal(
      refusal.claim({
        kind: 'wrong-machine',
        changeId: row.change_id,
        machine: row.machine,
      }),
    )
}

const defined = <T>(value: T | undefined, fallback: T) => (value === undefined ? fallback : value)
const dbJson = (value: unknown) => (value == null ? null : JSON.stringify(value))

export function localLifecycleChildWrites(database: Database): ChildWrites {
  return {
    ...localAttemptWrites(database),
    ...localResourceIntentWrites(database),
    ...localResourceObservationWrites(database),
    ...localClaimWrites(database),
  }
}

function localAttemptWrites(database: Database): Pick<ChildWrites, 'writeLifecycleAttempt'> {
  const change = (id: string) => localLifecycleFlowChange(database, id)
  const write = <T extends object>(operation: (now: string) => T) =>
    writeLocalLifecycle(database, operation)
  return {
    async writeLifecycleAttempt(rawId, body) {
      const id = localLifecycleId(rawId, invalid.attempt)
      const input = parse(schema.attempt, body, invalid.attempt)
      return write((now) => {
        const parent = change(id)
        if (
          !parent ||
          parent.ownerSession !== input.session ||
          parent.epoch !== input.epoch ||
          parent.leaseUntil === null ||
          parent.leaseUntil < now
        )
          return localLifecycleRefusal(refusal.fenced(parent))
        const flowProvision = isTasklessFlowProvision(parent, input)
        if (!flowProvision && !lifecycleAttemptHasRequiredTask(parent.taskKey, input.stage))
          return localLifecycleRefusal(refusal.taskRequired(rawId))
        const existing = database
          .query<Record<string, unknown>, SQLQueryBindings[]>(
            `SELECT * FROM lifecycle_stage_attempt WHERE change_id=? AND stage=? AND attempt=?`,
          )
          .get(id, input.stage, input.attempt)
        const current = existing ? attemptRow(existing, true) : null
        const pinned = database
          .query<{ workflow_version_id: string | null }, [string]>(
            'SELECT workflow_version_id FROM lifecycle_change WHERE id=?',
          )
          .get(id)?.workflow_version_id
        if (lifecycleStepNeedsMove(pinned != null, input.step, current?.step))
          return localLifecycleRefusal(lifecycleMoveRefusal.stale(id))
        if (input.idempotencyKey != null) {
          const holder = database
            .query<{ stage: string; attempt: number }, [string, string, string, number]>(
              `SELECT stage, attempt FROM lifecycle_stage_attempt WHERE change_id=? AND idempotency_key=?
              AND (stage <> ? OR attempt <> ?)`,
            )
            .get(id, input.idempotencyKey, input.stage, input.attempt)
          if (holder) return localLifecycleRefusal(refusal.idempotencyKeyUsed(rawId, holder))
        }
        if (current && !attemptTransitionAllowed(current.status, input.status))
          return localLifecycleRefusal(refusal.fenced(parent))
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
            nullableRecordIso(input.startedAt ?? current?.startedAt),
            nullableRecordIso(defined(input.endedAt, current?.endedAt)),
            current?.createdAt ?? now,
            now,
          )
        const stage = furthestLifecycleStage(parent.currentStage, input.stage)
        if (!flowProvision && stage !== parent.currentStage)
          database
            .query('UPDATE lifecycle_change SET current_stage=?,updated_at=? WHERE id=?')
            .run(stage, now, id)
        return attemptRow(saved!, true)
      })
    },
  }
}

function localResourceIntentWrites(
  database: Database,
): Pick<ChildWrites, 'writeLifecycleResourceIntent'> {
  const change = (id: string) => localLifecycleChange(database, id)
  const write = <T extends object>(operation: (now: string) => T) =>
    writeLocalLifecycle(database, operation)
  return {
    async writeLifecycleResourceIntent(rawId, body) {
      const parsed = schema.resourceIntent.safeParse(body)
      if (!parsed.success)
        return localLifecycleRefusal(
          missingChildResourceName(parsed.error) ? invalid.childName : invalid.resourceIntent,
        )
      const input = parsed.data
      const id = localLifecycleId(rawId, invalid.resourceIntent)
      return write((now) => {
        const parent = change(id)
        const selector = parent?.taskKey ?? parent?.id
        if (
          !parent ||
          parent.ownerSession !== input.session ||
          parent.epoch !== input.epoch ||
          parent.leaseUntil === null ||
          parent.leaseUntil < now
        )
          return localLifecycleRefusal(refusal.resource('fenced', selector))
        if (parent.outcome !== null && input.desired !== 'released')
          return localLifecycleRefusal(refusal.resource('closed', selector))
        if (
          input.parentId != null &&
          !database
            .query('SELECT id FROM lifecycle_resource WHERE id=? AND change_id=?')
            .get(input.parentId.toLowerCase(), id)
        )
          return localLifecycleRefusal(refusal.resource('parent-missing', rawId))
        const existing = database
          .query<
            Record<string, unknown>,
            SQLQueryBindings[]
          >(`SELECT * FROM lifecycle_resource WHERE change_id=? AND kind=? AND parent_id IS ?
          AND name IS ? AND path IS ? ORDER BY id LIMIT 1`)
          .get(
            id,
            input.kind,
            input.parentId?.toLowerCase() ?? null,
            input.name ?? null,
            input.path ?? null,
          )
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
            input.parentId?.toLowerCase() ?? null,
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
        return saved
          ? resourceRow(saved, true)
          : localLifecycleRefusal(refusal.resource('conflict', selector))
      })
    },
  }
}

function localResourceObservationWrites(
  database: Database,
): Pick<ChildWrites, 'writeLifecycleResourceObservation'> {
  return {
    async writeLifecycleResourceObservation(rawId, body) {
      const id = localLifecycleId(rawId, invalid.resourceObservation)
      const input = parse(schema.resourceObservation, body, invalid.resourceObservation)
      return writeLocalLifecycle(database, (now) => {
        const raw = database
          .query<Record<string, unknown>, SQLQueryBindings[]>(
            'SELECT * FROM lifecycle_resource WHERE id=?',
          )
          .get(id)
        if (!raw) return localLifecycleRefusal(refusal.resource('not-found'))
        const current = resourceRow(raw, true)
        const parent = localLifecycleFlowChange(database, current.changeId)
        if (current.machine !== input.machine)
          return localLifecycleRefusal(refusal.resource('wrong-machine'))
        if (
          !parent ||
          parent.ownerSession !== input.session ||
          parent.epoch !== input.epoch ||
          parent.leaseUntil === null ||
          parent.leaseUntil < now
        )
          return localLifecycleRefusal(refusal.resource('fenced'))
        if (input.renameBranch) {
          const decision = flowTreeBranchRename(parent, current, input.renameBranch)
          if (decision === 'conflict') return localLifecycleRefusal(refusal.resource('conflict'))
          if (decision === 'already-renamed') return current
        }
        return resourceRow(
          database
            .query<Record<string, unknown>, SQLQueryBindings[]>(`
          UPDATE lifecycle_resource SET observed=?,desired=?,undo=?,branch=?,observed_at=?,epoch=?,updated_at=? WHERE id=? RETURNING *
        `)
            .get(
              input.observed,
              input.desired ?? current.desired,
              dbJson(defined(input.undo, current.undo)),
              input.renameBranch?.to ?? current.branch,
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
    async takeLifecycleClaim(rawId, body) {
      const id = localLifecycleId(rawId, invalid.claimTake)
      const input = parse(
        schema.claimTake,
        {
          holder_kind: body.holderKind,
          holder_id: body.holderId,
          machine: body.machine,
          live_until: body.liveUntil,
        },
        invalid.claimTake,
      )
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
              input.holder_kind,
              input.holder_id,
              input.machine,
              nullableRecordIso(input.live_until),
              now,
            )!,
        )
      })
    },
    async clearLifecycleClaim(rawId, body) {
      const id = localLifecycleId(rawId, invalid.claimClear)
      const { machine } = parse(schema.claimClear, body, invalid.claimClear)
      return write((now) => {
        const resource = database
          .query<{ machine: string; change_id: string; claim_machine: string }, [string]>(`
          SELECT resource.machine,resource.change_id,claim.machine claim_machine FROM lifecycle_claim claim
          JOIN lifecycle_resource resource ON resource.id=claim.resource_id WHERE claim.id=?
        `)
          .get(id)
        assertClaimMachine(resource, machine, resource?.claim_machine)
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
