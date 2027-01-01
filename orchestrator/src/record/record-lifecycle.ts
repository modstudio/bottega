// concern: record-lifecycle
/** The only SQL adapter for hosted lifecycle changes and fenced stage attempts. */

import type { SQL } from 'bun'
import {
  attemptTransitionAllowed,
  flowTreeBranchRename,
  isTasklessFlowProvision,
  LIFECYCLE_LEASE_MAX_SECONDS,
  type LifecycleAttemptRecord,
  type LifecycleAttemptWrite,
  type LifecycleChangeOpenResult,
  type LifecycleChangeRecord,
  type LifecycleClaimClear,
  type LifecycleClaimRecord,
  type LifecycleClaimTake,
  type LifecycleClaimWriteResult,
  type LifecycleCloseResult,
  type LifecycleCloseWrite,
  type LifecycleFlowAssign,
  type LifecycleFlowFence,
  type LifecycleFlowList,
  type LifecycleFlowOpen,
  type LifecycleFlowPosition,
  type LifecycleFlowResult,
  type LifecycleResourceIntentWrite,
  type LifecycleResourceObservationWrite,
  type LifecycleResourceRecord,
  type LifecycleResourceWriteResult,
  type LifecycleStageFailureCount,
  type LifecycleTenant,
  type ListedLifecycleFlow,
  lifecycleAttemptHasRequiredTask,
  lifecycleStepNeedsMove,
} from '../../../shared/lifecycle-contract.ts'
import {
  FORWARD_LIFECYCLE_STAGES,
  furthestLifecycleStage,
  LIFECYCLE_OPEN_STEP_STATUSES_SQL,
  type LifecycleStage,
} from '../../../shared/lifecycle-stages.ts'
import { bindJsonb } from '../../../shared/record/jsonb-sql.ts'
import { newRecordId } from '../../../shared/record/schema.ts'
import { bindTenant } from '../../../shared/record/tenant.ts'
import { recordIso } from '../../../shared/record-timestamp.ts'
import {
  activeRoundSql,
  hostedLifecycleNumberIdentity,
} from '../identity/lifecycle-flow-identity.ts'
import { moveAssignedLifecycleFlow } from './record-lifecycle-move.ts'
import { LifecycleMoveRefusal, lifecycleMoveRefusal } from './record-lifecycle-refusal.ts'
import {
  attemptRow,
  changeRow,
  claimRow,
  flowChangeRow,
  listedFlow,
  resourceRow,
} from './record-lifecycle-rows.ts'
import { recordPool } from './record-pool.ts'
import { allocateRecordSequence, FLOW_NUMBER_SEQUENCE } from './record-sequence.ts'
import {
  lockTaskWorkflow,
  openTaskFlowNumber,
  refuseHostedCursor,
} from './record-task-flow-reservation.ts'

async function tenant<T>(input: LifecycleTenant, operation: (tx: SQL) => Promise<T>): Promise<T> {
  return recordPool(input.url).begin(async (tx) => {
    await bindTenant(tx, input)
    return operation(tx)
  })
}

/** Takes over a start that stopped halfway; the new epoch fences any start still in progress. */
async function recoverUnstartedFlow(tx: SQL, input: LifecycleTenant & LifecycleFlowOpen) {
  const lockKey = JSON.stringify(['workflow-compose', input.projectId, input.session])
  await tx`SELECT pg_advisory_xact_lock(hashtextextended(${lockKey}, 0))`
  const [row] = await tx`
    UPDATE lifecycle_change SET owner_machine=${input.machine},epoch=epoch+1,updated_at=now(),
      lease_until=clock_timestamp()+make_interval(secs => ${LIFECYCLE_LEASE_MAX_SECONDS})
    WHERE id=(SELECT id FROM lifecycle_change
      WHERE project_id=${input.projectId}::uuid AND space_id=${input.spaceId}::uuid
        AND owner_session=${input.session} AND number IS NOT NULL
        AND task_key IS NULL AND outcome IS NULL AND workflow_version_id IS NULL
      ORDER BY number LIMIT 1 FOR UPDATE)
    RETURNING *
  `
  return row ? changeRow(row) : null
}

export async function openLifecycleFlow(
  input: LifecycleTenant & LifecycleFlowOpen,
): Promise<LifecycleChangeRecord> {
  return tenant(input, async (tx) => {
    if (input.compose) {
      const existing = await recoverUnstartedFlow(tx, input)
      if (existing) return existing
    }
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

export async function assignLifecycleFlow(
  input: LifecycleTenant & LifecycleFlowAssign,
): Promise<LifecycleFlowResult> {
  return tenant(input, async (tx) => {
    const change = await lockFlowForHolder(tx, input)
    if (!change || change.task_key !== null || change.current_stage !== 'explore')
      return { kind: 'fenced' }
    const projectId = String(change.project_id)
    await lockTaskWorkflow(tx, projectId, input.taskKey)
    const [{ live }] = await tx`
      SELECT lease_until >= clock_timestamp() AS live FROM lifecycle_change WHERE id=${input.id}::uuid
    `
    if (!live) return { kind: 'fenced' }
    await refuseHostedCursor(tx, projectId, input.taskKey)
    const number = await openTaskFlowNumber(tx, projectId, input.taskKey)
    if (number !== null) return { kind: 'task-has-flow', number }
    const rows = await tx`
      UPDATE lifecycle_change SET task_key=${input.taskKey}, kind=${input.kind}, current_stage='open',
        attempt=(SELECT COALESCE(MAX(attempt),0)+1 FROM lifecycle_change
                 WHERE project_id=${projectId}::uuid AND task_key=${input.taskKey}),
        updated_at=now()
      WHERE id=${input.id}::uuid AND lease_until >= clock_timestamp() RETURNING *
    `
    if (!rows[0]) return { kind: 'fenced' }
    const assigned = input.move ? await moveAssignedLifecycleFlow(tx, input) : null
    return { kind: 'ok', change: assigned?.change ?? changeRow(rows[0]) }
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
    await lockTaskWorkflow(tx, input.projectId, input.taskKey)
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

async function hostedLifecycleFlowRows(
  tx: SQL,
  input: LifecycleFlowList & { spaceId: string; limit: number },
): Promise<ListedLifecycleFlow[]> {
  const { spaceId, projectId, session, taskKeys, keyless, open, updatedSince, after, limit } = input
  const rows = await tx`
    WITH page AS (
      SELECT c.*, p.name AS project_name, w.slug AS workflow_slug, wv.n AS workflow_n,
        sc.slug AS catalogue_slug, cv.n AS catalogue_n
      FROM lifecycle_change c
      JOIN project p ON p.id=c.project_id AND p.space_id=c.space_id
      JOIN workflow_version wv ON wv.id=c.workflow_version_id AND wv.space_id=c.space_id
      JOIN workflow w ON w.id=wv.workflow_id AND w.space_id=c.space_id
      JOIN step_catalogue_version cv ON cv.id=c.catalogue_version_id AND cv.space_id=c.space_id
      JOIN step_catalogue sc ON sc.id=cv.catalogue_id AND sc.space_id=c.space_id
      JOIN LATERAL (
        SELECT status,updated_at FROM lifecycle_stage_attempt
        WHERE change_id=c.id AND space_id=c.space_id AND step IS NOT NULL
        ORDER BY created_at DESC,id DESC LIMIT 1
      ) latest ON true
      WHERE c.space_id=${spaceId}::uuid
        AND ${tx.unsafe(activeRoundSql)}
        AND (${projectId ?? null}::uuid IS NULL OR c.project_id=${projectId ?? null}::uuid)
        AND (${session ?? null}::text IS NULL OR c.owner_session=${session ?? null})
        AND (${taskKeys === undefined} OR c.task_key=ANY(${tx.array(taskKeys ?? [], 'text')}))
        AND (NOT ${keyless ?? false} OR c.task_key IS NULL)
        AND (NOT ${open ?? false} OR (c.outcome IS NULL AND latest.status IN (${tx.unsafe(LIFECYCLE_OPEN_STEP_STATUSES_SQL)})))
        AND (${updatedSince ?? null}::timestamptz IS NULL OR GREATEST(c.updated_at,latest.updated_at)>=${updatedSince ?? null}::timestamptz)
        AND (${after ?? null}::uuid IS NULL OR c.id>${after ?? null}::uuid)
      ORDER BY c.id LIMIT ${limit + 1}
    )
    SELECT page.*,
      (SELECT jsonb_agg(to_jsonb(a) ORDER BY a.created_at,a.id)
       FROM lifecycle_stage_attempt a
       WHERE a.change_id=page.id AND a.space_id=page.space_id AND a.step IS NOT NULL) AS attempts,
      (SELECT jsonb_agg(to_jsonb(o) ORDER BY o.id)
       FROM workflow_obligation o JOIN lifecycle_stage_attempt a ON a.id=o.stage_attempt_id
       WHERE a.change_id=page.id AND a.space_id=page.space_id AND a.step IS NOT NULL
         AND o.space_id=page.space_id AND o.satisfied_at IS NULL AND o.abandoned_at IS NULL) AS obligations,
      (SELECT jsonb_agg(r.path ORDER BY r.id)
       FROM lifecycle_resource r
       WHERE r.change_id=page.id AND r.space_id=page.space_id AND r.kind='tree'
         AND r.path IS NOT NULL AND r.observed<>'absent') AS tree_paths
    FROM page ORDER BY page.id
  `
  return rows.map((row: Record<string, unknown>) =>
    listedFlow(
      row,
      (row.attempts ?? []) as Record<string, unknown>[],
      (row.obligations ?? []) as Record<string, unknown>[],
      (row.tree_paths ?? []) as string[],
      false,
    ),
  )
}

export function listLifecycleFlows(input: LifecycleTenant & LifecycleFlowList & { limit: number }) {
  return tenant(input, (tx) => hostedLifecycleFlowRows(tx, input))
}

export async function listLifecycleChanges(
  input: LifecycleTenant & {
    projectId: string
    number?: number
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
        AND ${hostedLifecycleNumberIdentity(tx, input.projectId, input.number)}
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
): Promise<LifecycleFlowPosition['change'] | null> {
  return tenant(input, async (tx) => {
    const rows = await tx`
      SELECT * FROM lifecycle_change
      WHERE space_id=${input.spaceId}::uuid AND id=${input.id}::uuid
    `
    return rows[0] ? flowChangeRow(rows[0] as Record<string, unknown>, false) : null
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
    if (input.parentId != null) {
      const [parent] = await tx`
        SELECT id FROM lifecycle_resource
        WHERE id=${input.parentId}::uuid AND change_id=${input.changeId}::uuid
      `
      if (!parent) return { kind: 'parent-missing' }
    }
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
      SELECT r.*,c.number flow_number,c.task_key flow_key,c.workflow_version_id flow_workflow,
        c.epoch owner_epoch,c.owner_session,c.lease_until >= now() AS lease_live
      FROM lifecycle_resource r
      JOIN lifecycle_change c ON c.id=r.change_id
      WHERE r.id=${input.id}::uuid AND c.space_id=${input.spaceId}::uuid
      FOR SHARE OF c FOR UPDATE OF r
    `
    const [row] = current
    if (!row) return { kind: 'not-found' }
    if (String(row.machine) !== input.machine) return { kind: 'wrong-machine' }
    if (input.renameBranch) {
      if (
        Number(row.owner_epoch) !== input.epoch ||
        row.owner_session !== input.session ||
        !row.lease_live
      )
        return { kind: 'fenced' }
      const decision = flowTreeBranchRename(
        {
          id: String(row.change_id),
          number: row.flow_number == null ? null : Number(row.flow_number),
          taskKey: row.flow_key,
          workflowVersionId: row.flow_workflow,
        },
        resourceRow(row),
        input.renameBranch,
      )
      if (decision === 'conflict') return { kind: 'conflict' }
      if (decision === 'already-renamed') return { kind: 'ok', resource: resourceRow(row) }
    }
    const rows = await tx`
      UPDATE lifecycle_resource r
      SET branch=COALESCE(${input.renameBranch?.to ?? null},r.branch),
        observed=${input.observed},desired=COALESCE(${input.desired ?? null},r.desired),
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

export class LifecycleIdempotencyKeyUsedError extends Error {
  readonly holder: { stage: string; attempt: number }

  constructor(holder: { stage: string; attempt: number }) {
    super('lifecycle idempotency key is already used')
    this.holder = holder
  }
}

async function advanceLifecycleStage(
  tx: SQL,
  input: LifecycleAttemptWrite,
  current: LifecycleStage | null | undefined,
) {
  if (current === undefined) return
  const stage = furthestLifecycleStage(current, input.stage)
  if (stage === current) return
  await tx`
    UPDATE lifecycle_change SET current_stage=${stage},updated_at=now()
    WHERE id=${input.changeId}::uuid
  `
}

async function lockAttemptWriter(tx: SQL, input: LifecycleAttemptWrite) {
  const changes = await tx`
      SELECT number,task_key,workflow_version_id,current_stage FROM lifecycle_change WHERE id=${input.changeId}::uuid
        AND epoch=${input.epoch} AND owner_session=${input.session}
      FOR UPDATE
    `
  if (!changes[0]) return false
  const [{ live }] = await tx`
      SELECT lease_until >= clock_timestamp() AS live FROM lifecycle_change WHERE id=${input.changeId}::uuid
    `
  if (!live) return false
  const [change] = changes
  const flowProvision = isTasklessFlowProvision(
    {
      number: change.number == null ? null : Number(change.number),
      taskKey: change.task_key,
      workflowVersionId: change.workflow_version_id,
    },
    input,
  )
  if (!flowProvision && !lifecycleAttemptHasRequiredTask(change.task_key, input.stage))
    throw new LifecycleAttemptTaskRequiredError()
  return {
    pinned: changes[0].workflow_version_id !== null,
    stage: flowProvision ? undefined : (change.current_stage as LifecycleStage | null),
  }
}

async function refuseAttemptKeyCollision(tx: SQL, input: LifecycleAttemptWrite) {
  if (input.idempotencyKey == null) return
  const [holder] = await tx`
      SELECT stage, attempt FROM lifecycle_stage_attempt
      WHERE change_id=${input.changeId}::uuid AND idempotency_key=${input.idempotencyKey}
        AND (stage <> ${input.stage} OR attempt <> ${input.attempt})
    `
  if (holder)
    throw new LifecycleIdempotencyKeyUsedError({
      stage: String(holder.stage),
      attempt: Number(holder.attempt),
    })
}

async function getWritableAttempt(tx: SQL, input: LifecycleAttemptWrite, pinned: boolean) {
  const existing = await tx`
      SELECT * FROM lifecycle_stage_attempt
      WHERE change_id=${input.changeId}::uuid AND stage=${input.stage} AND attempt=${input.attempt}
    `
  if (lifecycleStepNeedsMove(pinned, input.step, existing[0]?.step))
    throw new LifecycleMoveRefusal(lifecycleMoveRefusal.stale(input.changeId))
  await refuseAttemptKeyCollision(tx, input)
  return existing
}

export async function writeLifecycleAttempt(
  input: LifecycleTenant & LifecycleAttemptWrite,
): Promise<LifecycleAttemptRecord | null> {
  return tenant(input, async (tx) => {
    const holder = await lockAttemptWriter(tx, input)
    if (!holder) return null
    const existing = await getWritableAttempt(tx, input, holder.pinned)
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
      if (rows[0]) await advanceLifecycleStage(tx, input, holder.stage)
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
    if (rows[0]) await advanceLifecycleStage(tx, input, holder.stage)
    return rows[0] ? attemptRow(rows[0] as Record<string, unknown>) : null
  })
}
