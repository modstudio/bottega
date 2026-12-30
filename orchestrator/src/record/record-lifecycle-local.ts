// concern: local lifecycle persistence
/** Implements the lifecycle client contract over the local-only SQLite store. */
import type { Database, SQLQueryBindings } from 'bun:sqlite'
import { PLATFORM_SLUG } from '../../../shared/brand.ts'
import { lifecycleIdSchema } from '../../../shared/lifecycle-contract.ts'
import { FORWARD_LIFECYCLE_STAGES } from '../../../shared/lifecycle-stages.ts'
import { newRecordId } from '../../../shared/record-id.ts'
import {
  LIFECYCLE_ATTEMPTS_PAGE_LIMIT,
  LIFECYCLE_CHANGES_PAGE_LIMIT,
  LIFECYCLE_CLAIMS_PAGE_LIMIT,
  LIFECYCLE_RESOURCES_PAGE_LIMIT,
} from '../../../shared/record-paging-contract.ts'
import { db } from '../database/db.ts'
import { nextLocalLifecycleNumber } from '../database/lifecycle-number.ts'
import {
  LifecycleLeaseHeldError,
  type RecordLifecycleClient,
} from './record-api-client-lifecycle.ts'
import { pageRecordItems } from './record-cursor.ts'
import { LIFECYCLE_LEASE_MAX_SECONDS } from './record-lifecycle.ts'
import { localLifecycleChildWrites } from './record-lifecycle-local-children.ts'
import {
  localLifecycleChange,
  localLifecycleFenced,
  localLifecycleRefusal,
  showLocalLifecycleChange as show,
  writeLocalLifecycle,
} from './record-lifecycle-local-support.ts'
import { attemptRow, changeRow, claimRow, resourceRow } from './record-lifecycle-rows.ts'

export function localLifecycleClient(database = db()): RecordLifecycleClient {
  return {
    ...localLifecycleFlowWrites(database),
    ...localLifecycleReads(database),
    ...localLifecycleLeaseWrites(database),
    ...localLifecycleChildWrites(database),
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
  const nextAttempt = (projectId: string, taskKey: string) =>
    database
      .query<{ attempt: number }, [string, string]>(`
      SELECT COALESCE(MAX(attempt),0)+1 AS attempt FROM lifecycle_change WHERE project_id=? AND task_key=?
    `)
      .get(projectId, taskKey)!.attempt
  const assertTaskAvailable = (projectId: string, taskKey: string) => {
    const existing = database
      .query<{ number: number }, [string, string]>(`
      SELECT number FROM lifecycle_change WHERE project_id=? AND task_key=? AND number IS NOT NULL AND outcome IS NULL
    `)
      .get(projectId, taskKey)
    if (existing)
      localLifecycleRefusal(
        `the task already has open flow ${existing.number}`,
        show(taskKey),
        'lifecycle_task_has_flow',
      )
  }
  const flowConflict = (id: string): never =>
    localLifecycleRefusal(
      'the flow is not eligible for this write with the supplied lease',
      show(id),
      'lifecycle_conflict',
    )
  return {
    async openLifecycleFlow({ projectId, session, machine }) {
      return write((now) => {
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
            new Date(Date.parse(now) + LIFECYCLE_LEASE_MAX_SECONDS * 1000).toISOString(),
            now,
            now,
            now,
          )
        return change(id)!
      })
    },
    async assignLifecycleFlow({ id, session, epoch, taskKey, kind }) {
      return write((now) => {
        const row = change(id)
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
          return flowConflict(id)
        assertTaskAvailable(row.projectId, taskKey)
        database
          .query(`
          UPDATE lifecycle_change SET task_key=?,kind=?,current_stage='open',attempt=?,updated_at=? WHERE id=?
        `)
          .run(taskKey, kind, nextAttempt(row.projectId, taskKey), now, id)
        return change(id)!
      })
    },
    async makeLifecycleFlowCurrent({ id, session, epoch }) {
      return write((now) => {
        const result = database
          .query(`
          UPDATE lifecycle_change SET current_at=?,updated_at=? WHERE id=? AND number IS NOT NULL
            AND outcome IS NULL AND owner_session=? AND epoch=? AND lease_until>=?
        `)
          .run(now, now, id, session, epoch, now)
        if (!result.changes) return flowConflict(id)
        return change(id)!
      })
    },
    async openLifecycleChange({ projectId, taskKey, mode }) {
      return write((now) => {
        assertTaskAvailable(projectId, taskKey)
        const id = newRecordId()
        database
          .query(`
          INSERT INTO lifecycle_change (id,project_id,task_key,attempt,mode,created_at,updated_at) VALUES (?,?,?,?,?,?,?)
        `)
          .run(id, projectId, taskKey, nextAttempt(projectId, taskKey), mode, now, now)
        return change(id)!
      })
    },
  }
}

function localPageId(value: string | undefined, kind: 'change' | 'attempt' | 'resource' | 'claim') {
  if (!value) return ''
  const id = lifecycleIdSchema.safeParse(value)
  if (!id.success)
    localLifecycleRefusal(`invalid lifecycle ${kind} list query`, undefined, undefined, 400)
  return id.data.toLowerCase()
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
  const change = (id: string) => localLifecycleChange(database, id)
  const readPage = <T extends { id: string }>(items: T[], limit: number) =>
    pageRecordItems(
      items,
      limit,
      (row) => row.id,
      false,
      (cursor) => cursor,
    )
  return {
    async getLifecycleChange(id) {
      return (
        change(id.toLowerCase()) ??
        localLifecycleRefusal('lifecycle change not found', undefined, undefined, 404)
      )
    },
    async listLifecycleChanges({ projectId, taskKey, after, open, failedAfterLand }) {
      const rows = database
        .query<Record<string, unknown>, SQLQueryBindings[]>(`
        SELECT * FROM lifecycle_change WHERE project_id=? AND (? IS NULL OR task_key=?)
          AND id>? AND (?=0 OR outcome IS NULL)
          AND (?=0 OR EXISTS (
            SELECT 1 FROM lifecycle_stage_attempt latest WHERE latest.change_id=lifecycle_change.id
              AND latest.stage IN (SELECT value FROM json_each(?))
              AND latest.attempt=(SELECT MAX(candidate.attempt) FROM lifecycle_stage_attempt candidate
                WHERE candidate.change_id=latest.change_id AND candidate.stage=latest.stage)
              AND latest.status='failed'
          )) ORDER BY id LIMIT ?
      `)
        .all(
          projectId,
          taskKey || null,
          taskKey || null,
          localPageId(after, 'change'),
          Number(Boolean(open)),
          Number(Boolean(failedAfterLand)),
          JSON.stringify(FORWARD_LIFECYCLE_STAGES),
          LIFECYCLE_CHANGES_PAGE_LIMIT + 1,
        )
      return readPage(rows.map(changeRow), LIFECYCLE_CHANGES_PAGE_LIMIT)
    },
    async listLifecycleAttempts({ changeId, after }) {
      const rows = database
        .query<Record<string, unknown>, [string, string, number]>(`
        SELECT * FROM lifecycle_stage_attempt WHERE change_id=? AND id>? ORDER BY id LIMIT ?
      `)
        .all(
          localPageId(changeId, 'attempt'),
          localPageId(after, 'attempt'),
          LIFECYCLE_ATTEMPTS_PAGE_LIMIT + 1,
        )
      return readPage(
        rows.map((row) => attemptRow(row, true)),
        LIFECYCLE_ATTEMPTS_PAGE_LIMIT,
      )
    },
    async listLifecycleResources({ changeId, after }) {
      const rows = database
        .query<Record<string, unknown>, [string, string, number]>(`
        SELECT * FROM lifecycle_resource WHERE change_id=? AND id>? ORDER BY id LIMIT ?
      `)
        .all(
          localPageId(changeId, 'resource'),
          localPageId(after, 'resource'),
          LIFECYCLE_RESOURCES_PAGE_LIMIT + 1,
        )
      return readPage(
        rows.map((row) => resourceRow(row, true)),
        LIFECYCLE_RESOURCES_PAGE_LIMIT,
      )
    },
    async listLifecycleClaims({ resourceId, after }) {
      const rows = database
        .query<Record<string, unknown>, [string, string, number]>(`
        SELECT * FROM lifecycle_claim WHERE resource_id=? AND id>? AND cleared_at IS NULL ORDER BY id LIMIT ?
      `)
        .all(
          localPageId(resourceId, 'claim'),
          localPageId(after, 'claim'),
          LIFECYCLE_CLAIMS_PAGE_LIMIT + 1,
        )
      return readPage(rows.map(claimRow), LIFECYCLE_CLAIMS_PAGE_LIMIT)
    },
    async listLifecycleStageFailures({ projectId, since }) {
      return database
        .query<
          { stage: (typeof FORWARD_LIFECYCLE_STAGES)[number]; failed: number },
          [string, string]
        >(`
        SELECT stage,count(*) AS failed FROM lifecycle_stage_attempt
          WHERE project_id=? AND status='failed' AND updated_at>=? GROUP BY stage ORDER BY stage
      `)
        .all(projectId, since)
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
    async takeLifecycleLease(id, { session, machine, ttlSeconds }) {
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
        const holder = change(id)
        if (!holder?.ownerSession || !holder.leaseUntil)
          throw new Error('record API returned an invalid lifecycle lease conflict')
        throw new LifecycleLeaseHeldError(holder.ownerSession, holder.leaseUntil)
      })
    },
    async renewLifecycleLease(id, { session, epoch, ttlSeconds }) {
      return write((now) => {
        const leaseUntil = new Date(Date.parse(now) + ttlSeconds * 1000).toISOString()
        const result = database
          .query(`
          UPDATE lifecycle_change SET lease_until=?,updated_at=? WHERE id=? AND owner_session=? AND epoch=? AND lease_until>=?
        `)
          .run(leaseUntil, now, id, session, epoch, now)
        if (!result.changes) localLifecycleFenced(change(id))
        return { leaseUntil }
      })
    },
    async releaseLifecycleLease(id, { session, epoch }) {
      return write((now) => {
        const result = database
          .query(`
          UPDATE lifecycle_change SET owner_session=NULL,owner_machine=NULL,lease_until=NULL,updated_at=?
            WHERE id=? AND owner_session=? AND epoch=?
        `)
          .run(now, id, session, epoch)
        if (!result.changes) localLifecycleFenced(change(id))
        return { released: true as const }
      })
    },
    async closeLifecycleChange(id, { session, epoch, outcome }) {
      return write((now) => {
        const row = change(id)
        if (!row)
          return localLifecycleRefusal(
            'lifecycle change not found',
            `${PLATFORM_SLUG} change list`,
            undefined,
            404,
          )
        const selector = row.taskKey ?? id
        if (row.outcome === outcome) return { kind: 'ok' as const }
        if (row.outcome !== null)
          return localLifecycleRefusal(
            'lifecycle change already closed with a different outcome',
            show(selector),
          )
        if (
          row.ownerSession !== session ||
          row.epoch !== epoch ||
          row.leaseUntil === null ||
          row.leaseUntil < now
        )
          return localLifecycleRefusal('lifecycle close lost its lease', show(selector))
        const resources = database
          .query<{ kind: string; label: string }, [string]>(`
          SELECT kind, COALESCE(path,name,branch,id) AS label FROM lifecycle_resource
          WHERE change_id=? AND (observed<>'absent' OR observed_at IS NULL) ORDER BY id
        `)
          .all(id)
        if (resources.length)
          return localLifecycleRefusal(
            `lifecycle change still owns ${resources.map((row) => `${row.kind} ${row.label}`).join(', ')}`,
            `${PLATFORM_SLUG} change reconcile ${selector}`,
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
