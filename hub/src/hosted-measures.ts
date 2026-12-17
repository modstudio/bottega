import type { SQL } from 'bun'
import { HOSTED_STATUS_EVENT_TABLE } from '../../shared/hosted-hub-tables.ts'
import { hubInterval } from '../../shared/record/schema-hub.ts'
import { hostedTaskJoin } from './hosted-task-reference.ts'
import { type TaskIdentity, withHostedTenant } from './hosted-tenant.ts'
import {
  computeMeasures,
  type MeasureInterval,
  type MeasureScope,
  type MeasureStatusEvent,
  type Measures,
  type MeasureWindow,
} from './measures.ts'
import { bigintColumns, decodeRecordBigintColumns } from './record-bigint.ts'

type SqlTime = string | Date
const iso = (value: SqlTime) => new Date(value).toISOString()
const number = (value: string | number | bigint | null | undefined) => Number(value ?? 0)
const rows = <T>(value: unknown) => value as T[]

type RawInterval = {
  task_id: string | null
  task_key: string | null
  project_name: string | null
  project_id: string | null
  source: string
  start_at: SqlTime
  end_at: SqlTime
  open: string | number
  user_id: string | null
  vendor_tokens: string | number
  vendor_cost_usd: string | number | null
}

type RawEvent = {
  task_id: string
  task_key: string
  project: string
  project_id: string | null
  at: SqlTime
  to_status: string
}

const hubIntervalBigintColumns = bigintColumns(hubInterval)

export function asInterval(source: RawInterval): MeasureInterval {
  const row = decodeRecordBigintColumns(source, hubIntervalBigintColumns)
  return {
    source: row.source,
    startAt: iso(row.start_at),
    endAt: iso(row.end_at),
    open: number(row.open),
    userId: row.user_id,
    taskId: row.task_id,
    taskKey: row.task_key,
    project: row.project_name,
    projectId: row.project_id,
    vendorTokens: Number(row.vendor_tokens),
    vendorCostUsd: row.vendor_cost_usd == null ? null : Number(row.vendor_cost_usd),
  }
}

function asEvent(row: RawEvent): MeasureStatusEvent {
  return {
    taskId: row.task_id,
    taskKey: row.task_key,
    project: row.project,
    projectId: row.project_id,
    at: iso(row.at),
    toStatus: row.to_status,
  }
}

export async function loadHostedMeasureRows(
  databaseUrl: SQL,
  identity: TaskIdentity,
  window: MeasureWindow,
) {
  return withHostedTenant(databaseUrl, identity, async (tx) => {
    const events = rows<RawEvent>(
      await tx`
      SELECT t.id AS task_id, e.task_key, t.project, p.id AS project_id, e.at, e.to_status
      FROM hub_task_status_event e
      JOIN hub_task t ON ${hostedTaskJoin(tx, HOSTED_STATUS_EVENT_TABLE, 'e')}
      LEFT JOIN project p ON p.id=t.project_id AND p.retired_at IS NULL
      WHERE e.deleted_at IS NULL AND t.deleted_at IS NULL
        AND e.at >= ${window.from}::timestamptz AND e.at < ${window.to}::timestamptz
        AND e.to_status='done'`,
    ).map(asEvent)
    const shippedIds = [...new Set(events.map((event) => event.taskId))]
    const overlapping = rows<RawInterval>(
      await tx`
      SELECT t.id AS task_id, i.task_key, i.project_name, p.id AS project_id, i.source, i.start_at, i.end_at, i.open, i.user_id,
        i.vendor_tokens, i.vendor_cost_usd
      FROM hub_interval i
      LEFT JOIN hub_task t ON t.id=i.task_id AND t.space_id=i.space_id AND t.deleted_at IS NULL
      LEFT JOIN project p ON p.id=COALESCE(t.project_id,i.project_id) AND p.retired_at IS NULL
      WHERE i.start_at < ${window.to}::timestamptz AND i.end_at >= ${window.from}::timestamptz`,
    )
    const earlier = shippedIds.length
      ? rows<RawInterval>(
          await tx`
          SELECT t.id AS task_id, i.task_key, i.project_name, p.id AS project_id, i.source, i.start_at, i.end_at, i.open, i.user_id,
            i.vendor_tokens, i.vendor_cost_usd
          FROM hub_interval i
          JOIN hub_task t ON t.id=i.task_id AND t.space_id=i.space_id AND t.deleted_at IS NULL
          LEFT JOIN project p ON p.id=COALESCE(t.project_id,i.project_id) AND p.retired_at IS NULL
          WHERE t.id IN ${tx(shippedIds)} AND i.start_at < ${window.from}::timestamptz`,
        )
      : []
    return { intervals: [...overlapping, ...earlier].map(asInterval), events }
  })
}

export async function hostedMeasures(
  databaseUrl: SQL,
  identity: TaskIdentity,
  window: MeasureWindow,
  scope: MeasureScope,
): Promise<Measures> {
  return computeMeasures(await loadHostedMeasureRows(databaseUrl, identity, window), window, scope)
}

export function emptyHostedMeasures(window: MeasureWindow): Measures {
  return computeMeasures({ intervals: [], events: [] }, window, { kind: 'space' })
}

export type HostedMeasurePerson = { userId: string; name: string; email: string }

/** Members with attributed evidence in this window; this is not a user directory. */
export async function hostedMeasurePeople(
  databaseUrl: SQL,
  identity: TaskIdentity,
  window: MeasureWindow,
  project?: string,
): Promise<HostedMeasurePerson[]> {
  return withHostedTenant(databaseUrl, identity, async (tx) =>
    rows<{ user_id: string; name: string; email: string }>(
      await tx`
      SELECT DISTINCT u.id AS user_id,u.name,u.email,
        COALESCE(NULLIF(u.name,''),u.email) AS sort_name
      FROM hub_interval i
      JOIN membership m ON m.space_id=i.space_id AND m.user_id=i.user_id
      JOIN "user" u ON u.id=m.user_id
      WHERE i.space_id=${identity.spaceId}::uuid
        AND i.user_id IS NOT NULL
        AND i.start_at < ${window.to}::timestamptz AND i.end_at >= ${window.from}::timestamptz
        AND (${project ?? null}::text IS NULL OR i.project_name=${project ?? null})
      ORDER BY sort_name,u.email,u.id`,
    ).map((row) => ({ userId: row.user_id, name: row.name || row.email, email: row.email })),
  )
}
