// concern: local lifecycle persistence
/** Implements the lifecycle client contract over the local-only SQLite store. */

import type { Database, SQLQueryBindings } from 'bun:sqlite'
import {
  LIFECYCLE_LEASE_MAX_SECONDS,
  type LifecycleFlowList,
} from '../../../shared/lifecycle-contract.ts'
import {
  FORWARD_LIFECYCLE_STAGES,
  LIFECYCLE_OPEN_STEP_STATUSES_SQL,
} from '../../../shared/lifecycle-stages.ts'
import { newRecordId } from '../../../shared/record-id.ts'
import {
  LIFECYCLE_ATTEMPTS_PAGE_LIMIT,
  LIFECYCLE_CHANGES_PAGE_LIMIT,
  LIFECYCLE_CLAIMS_PAGE_LIMIT,
  LIFECYCLE_RESOURCES_PAGE_LIMIT,
} from '../../../shared/record-paging-contract.ts'
import { recordIso } from '../../../shared/record-timestamp.ts'
import { db } from '../database/db.ts'
import { nextLocalLifecycleNumber } from '../database/lifecycle-number.ts'
import {
  activeRoundSql,
  localLifecycleNumberIdentity,
} from '../identity/lifecycle-flow-identity.ts'
import {
  type RecordLifecycleClient,
  throwLifecycleLeaseHeld,
} from './record-api-client-lifecycle.ts'
import { pageRecordItems } from './record-cursor.ts'
import { lifecycleInput as schema } from './record-lifecycle-input.ts'
import { localLifecycleChildWrites } from './record-lifecycle-local-children.ts'
import { localLifecycleMoves, moveAssignedLocalFlow } from './record-lifecycle-local-move.ts'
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
  LifecycleMoveRefusal,
  lifecycleRefusal as refusal,
} from './record-lifecycle-refusal.ts'
import {
  attemptRow,
  changeRow,
  claimRow,
  listedFlow,
  resourceRow,
} from './record-lifecycle-rows.ts'
import { refuseLocalCursor, refuseLocalFlow } from './record-task-flow-reservation-local.ts'

export function localLifecycleClient(database = db()): RecordLifecycleClient {
  return {
    ...localLifecycleFlowWrites(database),
    ...localLifecycleReads(database),
    listLifecycleFlows: listLocalFlows(database),
    ...localLifecycleLeaseWrites(database),
    ...localLifecycleChildWrites(database),
    ...localLifecycleMoves(database),
  }
}

/** Takes over a start that stopped halfway; the new epoch fences any start still in progress. */
function recoverLocalUnstartedFlow(
  database: Database,
  flow: { projectId: string; session: string; machine: string },
  now: string,
  leaseUntil: string,
) {
  return database
    .query<{ id: string }, SQLQueryBindings[]>(`
    UPDATE lifecycle_change SET owner_machine=?,epoch=epoch+1,updated_at=?,lease_until=?
    WHERE id=(SELECT id FROM lifecycle_change
      WHERE project_id=? AND owner_session=? AND number IS NOT NULL
        AND task_key IS NULL AND outcome IS NULL AND workflow_version_id IS NULL
      ORDER BY number LIMIT 1)
    RETURNING id
  `)
    .get(flow.machine, now, leaseUntil, flow.projectId, flow.session)?.id
}

async function openLocalLifecycleFlow(
  database: Database,
  input: Parameters<RecordLifecycleClient['openLifecycleFlow']>[0],
) {
  const {
    projectId: rawProjectId,
    session,
    machine,
    compose,
  } = parse(schema.openFlow, input, invalid.openFlow)
  const projectId = rawProjectId.toLowerCase()
  return writeLocalLifecycle(database, (now) => {
    const leaseUntil = new Date(Date.parse(now) + LIFECYCLE_LEASE_MAX_SECONDS * 1000).toISOString()
    const existing = compose
      ? recoverLocalUnstartedFlow(database, { projectId, session, machine }, now, leaseUntil)
      : null
    if (existing) return localLifecycleChange(database, existing)!
    const id = newRecordId()
    database
      .query(`
          INSERT INTO lifecycle_change
          (id,project_id,number,attempt,mode,current_stage,owner_session,owner_machine,lease_until,epoch,current_at,created_at,updated_at)
          VALUES (?,?,?,1,'default','explore',?,?,?,1,?,?,?)
        `)
      .run(
        id,
        projectId,
        nextLocalLifecycleNumber(database, projectId),
        session,
        machine,
        leaseUntil,
        now,
        now,
        now,
      )
    return localLifecycleChange(database, id)!
  })
}

function nextAttempt(database: Database, projectId: string, taskKey: string) {
  return database
    .query<{ attempt: number }, [string, string]>(`
      SELECT COALESCE(MAX(attempt),0)+1 AS attempt FROM lifecycle_change WHERE project_id=? AND task_key=?
    `)
    .get(projectId, taskKey)!.attempt
}

async function assignLocalLifecycleFlow(
  database: Database,
  input: Parameters<RecordLifecycleClient['assignLifecycleFlow']>[0],
) {
  const id = localLifecycleId(input.id, invalid.assignment)
  const { session, epoch, taskKey, kind, move } = parse(
    schema.assignment,
    input,
    invalid.assignment,
  )
  try {
    return writeLocalLifecycle(database, (now) => {
      const row = localLifecycleChange(database, id)
      if (
        !row ||
        row.number === null ||
        row.outcome !== null ||
        row.taskKey !== null ||
        row.currentStage !== 'explore' ||
        row.ownerSession !== session ||
        row.epoch !== epoch ||
        row.leaseUntil === null ||
        row.leaseUntil < now
      )
        return localLifecycleRefusal(refusal.flowConflict(input.id))
      refuseLocalCursor(database, row.projectId, taskKey)
      refuseLocalFlow(database, row.projectId, taskKey)
      database
        .query(`
      UPDATE lifecycle_change SET task_key=?,kind=?,current_stage='open',attempt=?,updated_at=? WHERE id=?
    `)
        .run(taskKey, kind, nextAttempt(database, row.projectId, taskKey), now, id)
      if (move)
        return moveAssignedLocalFlow(database, { id, session, epoch, taskKey, kind, move }, now)
          .change
      return localLifecycleChange(database, id)!
    })
  } catch (error) {
    if (error instanceof LifecycleMoveRefusal) return localLifecycleRefusal(error.response)
    throw error
  }
}

function localLifecycleFlowWrites(
  database: Database,
): Pick<
  RecordLifecycleClient,
  'openLifecycleFlow' | 'assignLifecycleFlow' | 'makeLifecycleFlowCurrent' | 'openLifecycleChange'
> {
  const change = (id: string) => localLifecycleChange(database, id)
  const write = <T extends object>(operation: (now: string) => T) =>
    writeLocalLifecycle(database, operation)
  const flowConflict = (id: string): never => localLifecycleRefusal(refusal.flowConflict(id))
  return {
    openLifecycleFlow: (input) => openLocalLifecycleFlow(database, input),
    assignLifecycleFlow: (input) => assignLocalLifecycleFlow(database, input),
    async makeLifecycleFlowCurrent(input) {
      const id = localLifecycleId(input.id, invalid.current)
      const { session, epoch } = parse(schema.fence, input, invalid.current)
      return write((now) => {
        const result = database
          .query(`
          UPDATE lifecycle_change SET current_at=?,updated_at=? WHERE id=? AND number IS NOT NULL
            AND outcome IS NULL AND owner_session=? AND epoch=? AND lease_until>=?
        `)
          .run(now, now, id, session, epoch, now)
        if (!result.changes) return flowConflict(input.id)
        return change(id)!
      })
    },
    async openLifecycleChange(input) {
      const {
        projectId: rawProjectId,
        taskKey,
        mode,
      } = parse(schema.openChange, input, invalid.openChange)
      const projectId = rawProjectId.toLowerCase()
      return write((now) => {
        refuseLocalFlow(database, projectId, taskKey)
        const id = newRecordId()
        database
          .query(`
          INSERT INTO lifecycle_change (id,project_id,task_key,attempt,mode,created_at,updated_at) VALUES (?,?,?,?,?,?,?)
        `)
          .run(id, projectId, taskKey, nextAttempt(database, projectId, taskKey), mode, now, now)
        return change(id)!
      })
    },
  }
}

async function readLocalFlowChange(database: Database, id: string) {
  return (
    localLifecycleFlowChange(database, localLifecycleId(id, invalid.id)) ??
    localLifecycleRefusal(refusal.notFound)
  )
}

function localLifecycleReads(
  database: Database,
): Pick<
  RecordLifecycleClient,
  | 'getLifecycleChange'
  | 'listLifecycleChanges'
  | 'listLifecycleAttempts'
  | 'listLifecycleResources'
  | 'listLifecycleClaims'
  | 'listLifecycleStageFailures'
> {
  const readPage = <T extends { id: string }>(items: T[], limit: number) =>
    pageRecordItems(
      items,
      limit,
      (row) => row.id,
      false,
      (cursor) => cursor,
    )
  return {
    getLifecycleChange: (id) => readLocalFlowChange(database, id),
    async listLifecycleChanges(input) {
      const { projectId, limit, number, taskKey, after, open, failedAfterLand } = parse(
        schema.changes,
        {
          ...input,
          open: input.open === undefined ? undefined : String(input.open),
          failedAfterLand:
            input.failedAfterLand === undefined ? undefined : String(input.failedAfterLand),
          limit: LIFECYCLE_CHANGES_PAGE_LIMIT,
        },
        invalid.changes,
      )
      const rows = database
        .query<Record<string, unknown>, SQLQueryBindings[]>(`
        SELECT * FROM lifecycle_change WHERE project_id=? AND (? IS NULL OR task_key=?)
          AND ${localLifecycleNumberIdentity} AND id>? AND (?=0 OR outcome IS NULL)
          AND (?=0 OR EXISTS (
            SELECT 1 FROM lifecycle_stage_attempt latest WHERE latest.change_id=lifecycle_change.id
              AND latest.stage IN (SELECT value FROM json_each(?))
              AND latest.attempt=(SELECT MAX(candidate.attempt) FROM lifecycle_stage_attempt candidate
                WHERE candidate.change_id=latest.change_id AND candidate.stage=latest.stage)
              AND latest.status='failed'
          )) ORDER BY id LIMIT ?
      `)
        .all(
          projectId.toLowerCase(),
          taskKey ?? null,
          taskKey ?? null,
          number ?? null,
          projectId.toLowerCase(),
          number ?? null,
          after?.toLowerCase() ?? '',
          Number(Boolean(open)),
          Number(Boolean(failedAfterLand)),
          JSON.stringify(FORWARD_LIFECYCLE_STAGES),
          limit + 1,
        )
      return readPage(rows.map(changeRow), limit)
    },
    async listLifecycleAttempts(input) {
      const changeId = localLifecycleId(input.changeId, invalid.attempts)
      const { after, limit } = parse(
        schema.attempts,
        { after: input.after, limit: LIFECYCLE_ATTEMPTS_PAGE_LIMIT },
        invalid.attempts,
      )
      const rows = database
        .query<Record<string, unknown>, [string, string, number]>(`
        SELECT * FROM lifecycle_stage_attempt WHERE change_id=? AND id>? ORDER BY id LIMIT ?
      `)
        .all(changeId, after?.toLowerCase() ?? '', limit + 1)
      return readPage(
        rows.map((row) => attemptRow(row, true)),
        limit,
      )
    },
    async listLifecycleResources(input) {
      const changeId = localLifecycleId(input.changeId, invalid.resources)
      const { after, limit } = parse(
        schema.resources,
        { after: input.after, limit: LIFECYCLE_RESOURCES_PAGE_LIMIT },
        invalid.resources,
      )
      const rows = database
        .query<Record<string, unknown>, [string, string, number]>(`
        SELECT * FROM lifecycle_resource WHERE change_id=? AND id>? ORDER BY id LIMIT ?
      `)
        .all(changeId, after?.toLowerCase() ?? '', limit + 1)
      return readPage(
        rows.map((row) => resourceRow(row, true)),
        limit,
      )
    },
    async listLifecycleClaims(input) {
      const resourceId = localLifecycleId(input.resourceId, invalid.claims)
      const { after, limit } = parse(
        schema.claims,
        { after: input.after, limit: LIFECYCLE_CLAIMS_PAGE_LIMIT },
        invalid.claims,
      )
      const rows = database
        .query<Record<string, unknown>, [string, string, number]>(`
        SELECT * FROM lifecycle_claim WHERE resource_id=? AND id>? AND cleared_at IS NULL ORDER BY id LIMIT ?
      `)
        .all(resourceId, after?.toLowerCase() ?? '', limit + 1)
      return readPage(rows.map(claimRow), limit)
    },
    async listLifecycleStageFailures(input) {
      const projectId = localLifecycleId(input.projectId, invalid.projectId)
      const since = parse(schema.since, input.since, invalid.since)
      return database
        .query<
          { stage: (typeof FORWARD_LIFECYCLE_STAGES)[number]; failed: number },
          [string, string]
        >(`
        SELECT stage,count(*) AS failed FROM lifecycle_stage_attempt
          WHERE project_id=? AND status='failed' AND updated_at>=? GROUP BY stage ORDER BY stage
      `)
        .all(projectId, recordIso(since))
    },
  }
}

function localLifecycleLeaseWrites(
  database: Database,
): Pick<
  RecordLifecycleClient,
  'takeLifecycleLease' | 'renewLifecycleLease' | 'releaseLifecycleLease' | 'closeLifecycleChange'
> {
  const change = (id: string) => localLifecycleChange(database, id)
  const write = <T extends object>(operation: (now: string) => T) =>
    writeLocalLifecycle(database, operation)
  return {
    async takeLifecycleLease(rawId, input) {
      const id = localLifecycleId(rawId, invalid.lease)
      const { session, machine, ttlSeconds } = parse(schema.lease, input, invalid.lease)
      return write((now) => {
        const leaseUntil = new Date(Date.parse(now) + ttlSeconds * 1000).toISOString()
        const row = database
          .query<{ epoch: number }, SQLQueryBindings[]>(`
          UPDATE lifecycle_change SET current_at=CASE WHEN owner_session=? THEN current_at ELSE NULL END,
            owner_session=?,owner_machine=?,lease_until=?,epoch=epoch+1,updated_at=?
          WHERE id=? AND (owner_session IS NULL OR lease_until<? OR owner_session=?) RETURNING epoch
        `)
          .get(session, session, machine, leaseUntil, now, id, now, session)
        if (row) return { epoch: row.epoch, leaseUntil }
        return throwLifecycleLeaseHeld(refusal.leaseHeld(change(id))[0])
      })
    },
    async renewLifecycleLease(rawId, input) {
      const id = localLifecycleId(rawId, invalid.lease)
      const { session, epoch, ttlSeconds } = parse(schema.renew, input, invalid.lease)
      return write((now) => {
        const leaseUntil = new Date(Date.parse(now) + ttlSeconds * 1000).toISOString()
        const result = database
          .query(`
          UPDATE lifecycle_change SET lease_until=?,updated_at=? WHERE id=? AND owner_session=? AND epoch=? AND lease_until>=?
        `)
          .run(leaseUntil, now, id, session, epoch, now)
        if (!result.changes) localLifecycleRefusal(refusal.fenced(change(id)))
        return { leaseUntil }
      })
    },
    async releaseLifecycleLease(rawId, input) {
      const id = localLifecycleId(rawId, invalid.lease)
      const { session, epoch } = parse(schema.fence, input, invalid.lease)
      return write((now) => {
        const result = database
          .query(`
          UPDATE lifecycle_change SET owner_session=NULL,owner_machine=NULL,lease_until=NULL,updated_at=?
            WHERE id=? AND owner_session=? AND epoch=?
        `)
          .run(now, id, session, epoch)
        if (!result.changes) localLifecycleRefusal(refusal.fenced(change(id)))
        return { released: true as const }
      })
    },
    async closeLifecycleChange(rawId, input) {
      const id = localLifecycleId(rawId, invalid.close)
      const { session, epoch, outcome } = parse(schema.close, input, invalid.close)
      return write((now) => {
        const row = change(id)
        if (!row) return localLifecycleRefusal(refusal.close({ kind: 'not-found' }))
        const selector = row.taskKey ?? rawId
        if (row.outcome === outcome) return { kind: 'ok' as const }
        if (row.outcome !== null)
          return localLifecycleRefusal(
            refusal.close({
              kind: 'different-outcome',
              taskKey: selector,
              outcome: row.outcome,
            }),
          )
        if (
          row.ownerSession !== session ||
          row.epoch !== epoch ||
          row.leaseUntil === null ||
          row.leaseUntil < now
        )
          return localLifecycleRefusal(refusal.close({ kind: 'fenced', taskKey: selector }))
        const resources = database
          .query<{ kind: string; label: string }, [string]>(`
          SELECT kind, COALESCE(path,name,branch,id) AS label FROM lifecycle_resource
          WHERE change_id=? AND (observed<>'absent' OR observed_at IS NULL) ORDER BY id
        `)
          .all(id)
        if (resources.length)
          return localLifecycleRefusal(
            refusal.close({
              kind: 'resources-left',
              taskKey: selector,
              resources: resources.map((row) => `${row.kind} ${row.label}`),
            }),
          )
        database
          .query(`
          UPDATE lifecycle_change SET outcome=?,owner_session=NULL,owner_machine=NULL,lease_until=NULL,updated_at=? WHERE id=?
        `)
          .run(outcome, now, id)
        return { kind: 'ok' as const }
      })
    },
  }
}

const listLocalFlows =
  (database: Database): RecordLifecycleClient['listLifecycleFlows'] =>
  async (input) => {
    const filters = parse(
      schema.flows,
      {
        ...input,
        open: input.open === undefined ? undefined : String(input.open),
        keyless: input.keyless === undefined ? undefined : String(input.keyless),
        limit: input.limit ?? LIFECYCLE_CHANGES_PAGE_LIMIT,
      },
      invalid.flows,
    )
    return listLocalLifecycleFlows(database, filters)
  }

export function listLocalLifecycleFlows(database: Database, input: LifecycleFlowList) {
  const limit = input.limit ?? LIFECYCLE_CHANGES_PAGE_LIMIT
  return pageRecordItems(
    localLifecycleFlowRows(database, { ...input, limit }),
    limit,
    (row) => row.id,
    false,
    (row) => row,
  )
}

type Row = Record<string, unknown>
type Filters = LifecycleFlowList & { limit: number }

function localPage(database: Database, input: Filters) {
  const { projectId, session, taskKeys, keyless, open, updatedSince, after, limit } = input
  const project = projectId?.toLowerCase() ?? null
  return database
    .query<Row, (string | number | null)[]>(`
    WITH flows AS (
      SELECT c.*, p.name AS project_name, w.slug AS workflow_slug, wv.n AS workflow_n,
        sc.slug AS catalogue_slug, cv.n AS catalogue_n,
        (SELECT status FROM lifecycle_stage_attempt
         WHERE change_id=c.id AND step IS NOT NULL
         ORDER BY created_at DESC,id DESC LIMIT 1) AS latest_status,
        (SELECT updated_at FROM lifecycle_stage_attempt
         WHERE change_id=c.id AND step IS NOT NULL
         ORDER BY created_at DESC,id DESC LIMIT 1) AS latest_updated_at
      FROM lifecycle_change c
      JOIN project p ON p.record_id=c.project_id
      JOIN workflow_version wv ON wv.record_id=c.workflow_version_id
      JOIN workflow w ON w.record_id=wv.workflow_record_id
      JOIN step_catalogue_version cv ON cv.record_id=c.catalogue_version_id
      JOIN step_catalogue sc ON sc.record_id=cv.catalogue_record_id
      WHERE c.workflow_version_id IS NOT NULL AND c.id>?
        AND ${activeRoundSql}
        AND (? IS NULL OR c.project_id=?) AND (? IS NULL OR c.owner_session=?)
        AND (? IS NULL OR c.task_key IN (SELECT value FROM json_each(?)))
        AND (?=0 OR c.task_key IS NULL)
    )
    , page AS (
      SELECT * FROM flows WHERE latest_status IS NOT NULL
        AND (?=0 OR (outcome IS NULL AND latest_status IN (${LIFECYCLE_OPEN_STEP_STATUSES_SQL})))
        AND (? IS NULL OR MAX(julianday(updated_at),julianday(latest_updated_at))>=julianday(?))
      ORDER BY id LIMIT ?
    )
    SELECT page.*,
      (SELECT json_group_array(json_object(
        'id',a.id,'change_id',a.change_id,'stage',a.stage,'step',a.step,'attempt',a.attempt,
        'status',a.status,'epoch',a.epoch,'outputs',a.outputs,'error',a.error,'remedy',a.remedy,
        'idempotency_key',a.idempotency_key,'wait_name',a.wait_name,'wait_payload',a.wait_payload,
        'started_at',a.started_at,'ended_at',a.ended_at,'created_at',a.created_at,'updated_at',a.updated_at
      ) ORDER BY a.created_at,a.id)
      FROM lifecycle_stage_attempt a WHERE a.change_id=page.id AND a.step IS NOT NULL) AS attempts,
      (SELECT json_group_array(json_object(
        'id',o.record_id,'stage_attempt_id',o.stage_attempt_id,'step_ordinal',o.step_ordinal,
        'step_slug',o.step_slug,'floor',o.floor,'require_pull_request',o.require_pull_request,
        'expected_exit_code',o.expected_exit_code,'expected_status',o.expected_status,
        'floor_deferrable',o.floor_deferrable,'reason',o.reason,'session_id',o.session_id,
        'created_at',o.created_at,'operator_ruling',o.operator_ruling,
        'satisfied_at',o.satisfied_at,'satisfied_step_ordinal',o.satisfied_step_ordinal,
        'satisfied_step_slug',o.satisfied_step_slug,'satisfied_evidence',o.satisfied_evidence,
        'abandoned_at',o.abandoned_at,'abandoned_reason',o.abandoned_reason
      ) ORDER BY o.record_id)
      FROM workflow_obligation o JOIN lifecycle_stage_attempt a ON a.id=o.stage_attempt_id
      WHERE a.change_id=page.id AND a.step IS NOT NULL AND o.satisfied_at IS NULL AND o.abandoned_at IS NULL)
      AS obligations,
      (SELECT json_group_array(path ORDER BY id) FROM lifecycle_resource
       WHERE change_id=page.id AND kind='tree' AND path IS NOT NULL AND observed<>'absent') AS tree_paths
    FROM page ORDER BY id
  `)
    .all(
      after?.toLowerCase() ?? '',
      project,
      project,
      session ?? null,
      session ?? null,
      taskKeys === undefined ? null : 1,
      JSON.stringify(taskKeys ?? []),
      Number(Boolean(keyless)),
      Number(Boolean(open)),
      updatedSince ?? null,
      updatedSince ?? null,
      limit + 1,
    )
}

function localLifecycleFlowRows(database: Database, input: Filters) {
  return localPage(database, input).map((row) =>
    listedFlow(
      row,
      JSON.parse(String(row.attempts)),
      JSON.parse(String(row.obligations)),
      JSON.parse(String(row.tree_paths)),
      true,
    ),
  )
}
