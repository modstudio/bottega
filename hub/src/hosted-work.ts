import type { SQL } from 'bun'
import { z } from 'zod'
import {
  HOSTED_COMMENT_TABLE,
  HOSTED_DOCUMENT_TABLE,
  HOSTED_STATUS_EVENT_TABLE,
} from '../../shared/hosted-hub-tables.ts'
import { engagedMs, human } from '../../shared/interval.ts'
import { formatNoteLabel } from '../../shared/note-label.ts'
import { hubDay, hubInterval } from '../../shared/record/schema-hub.ts'
import { selectHostedReportSubscriptions } from './hosted-reports.ts'
import { hostedTaskJoin } from './hosted-task-reference.ts'
import { type TaskIdentity, withHostedTenant } from './hosted-tenant.ts'
import { computeMeasures, type MeasureInterval, type MeasureStatusEvent } from './measures.ts'
import {
  bigintColumns,
  decodeRecordBigintColumns,
  recordBigint,
  recordBigintSchema,
} from './record-bigint.ts'
import {
  type HostedTaskDetailRows,
  hostedTaskDetailFromRows,
  type TaskDetail,
} from './task-detail.ts'
import { formatTaskDocumentLabel } from './task-document-label.ts'
import {
  type BoardSourceRow,
  boardRecentSince,
  type CompletedRow,
  combineMachineDays,
  type DayIntervalRow,
  type IntervalRow,
  type MachineDayRow,
  type ProjectionProject,
  projectBoard,
  projectFlightDone,
  projectRatioSummary,
  projectSpendGrid,
  projectTasksInWindow,
  type WindowIntervalRow,
} from './task-projections.ts'

type SqlTime = string | Date
const iso = (value: SqlTime | null) => (value == null ? null : new Date(value).toISOString())
const number = (value: string | number | bigint | null | undefined) => Number(value ?? 0)
const HOSTED_STARTED_AT = new Date().toISOString()
const sqlTimeSchema = z.union([z.string(), z.date()])
const sqlNumberSchema = z.union([z.string(), z.number(), z.bigint()])
const hostedTaskRowSchema = z.object({
  id: z.string(),
  key: z.string(),
  project: z.string(),
  title: z.string().nullable(),
  status: z.string().nullable(),
  status_category: z.string().nullable(),
  parent_key: z.string().nullable(),
  body: z.string().nullable(),
  assignee: z.string().nullable(),
  source: z.string(),
  updated_at: sqlTimeSchema.nullable(),
  first_seen: sqlTimeSchema,
  closed_at: sqlTimeSchema.nullable(),
  space_name: z.string(),
})
const hostedCommentRowSchema = z.object({
  id: z.string(),
  body: z.string(),
  created_at: sqlTimeSchema,
  updated_at: sqlTimeSchema.nullable(),
  actor_user_id: z.string().nullable(),
  actor_name: z.string().nullable(),
  agent: z.string().nullable(),
})
const hostedDocumentRowSchema = z.object({
  id: z.string(),
  number: recordBigintSchema,
  role: z.string().nullable(),
  title: z.string(),
  body: z.string(),
  version: z.string(),
  created_at: sqlTimeSchema,
  updated_at: sqlTimeSchema,
})
const hostedStatusEventRowSchema = z.object({
  id: z.string(),
  at: sqlTimeSchema,
  from_status: z.string().nullable(),
  to_status: z.string(),
  actor_name: z.string().nullable(),
  agent: z.string().nullable(),
})
const hostedIntervalRowSchema = z.object({
  id: z.string().nullable(),
  task_key: z.string().nullable(),
  project: z.string().nullable(),
  source: z.string(),
  agent: z.string().nullable(),
  job: z.string().nullable(),
  start_at: sqlTimeSchema,
  end_at: sqlTimeSchema,
  claude_tokens: recordBigintSchema,
  vendor_tokens: recordBigintSchema,
  vendor_cost_usd: sqlNumberSchema.nullable(),
  open: recordBigintSchema,
  user_id: z.string().nullable(),
})
export const parseHostedIntervalRows = (rows: unknown) =>
  z.array(hostedIntervalRowSchema).parse(rows)

type ProjectInput = {
  spaceId: string
  spaceName: string
  name: string
  keyPrefixes: string[]
}
const projectsOf = (rows: ProjectInput[]): ProjectionProject[] =>
  rows.map((row) => ({
    name: row.name,
    spaceId: row.spaceId,
    spaceName: row.spaceName,
    settings: { keyPrefixes: row.keyPrefixes },
  }))

type RawInterval = Omit<
  IntervalRow,
  'start_at' | 'end_at' | 'claude_tokens' | 'vendor_tokens' | 'vendor_cost_usd' | 'open'
> & {
  start_at: SqlTime
  end_at: SqlTime
  claude_tokens: string | number | bigint
  vendor_tokens: string | number | bigint
  vendor_cost_usd: string | number | bigint | null
  open: string | number | bigint
}
type RawWindow = Omit<
  WindowIntervalRow,
  'start_at' | 'end_at' | 'task_updated_at' | 'task_closed_at'
> & {
  start_at: SqlTime
  end_at: SqlTime
  task_updated_at: SqlTime | null
  task_closed_at: SqlTime | null
}
const hubIntervalBigintColumns = bigintColumns(hubInterval)
export const interval = (source: RawInterval): IntervalRow => {
  const row = decodeRecordBigintColumns(source, hubIntervalBigintColumns)
  return {
    ...row,
    start_at: iso(row.start_at)!,
    end_at: iso(row.end_at)!,
    claude_tokens: Number(row.claude_tokens),
    vendor_tokens: Number(row.vendor_tokens),
    vendor_cost_usd: row.vendor_cost_usd == null ? null : Number(row.vendor_cost_usd),
    open: number(row.open),
  }
}
const windowInterval = (row: RawWindow): WindowIntervalRow => ({
  ...interval(row),
  task_project: row.task_project,
  task_title: row.task_title,
  task_status: row.task_status,
  task_status_category: row.task_status_category,
  task_source: row.task_source,
  task_updated_at: iso(row.task_updated_at),
  task_closed_at: iso(row.task_closed_at),
})

const rows = <T>(value: unknown) => value as T[]
const hubDayBigintColumns = bigintColumns(hubDay)
export function hostedDayRow(row: Record<string, unknown>): MachineDayRow {
  return Object.fromEntries(
    Object.entries(row).map(([key, value]) => [
      key,
      key === 'day' || key === 'collected_at'
        ? key === 'collected_at'
          ? iso(value as SqlTime)!
          : value
        : hubDayBigintColumns.has(key)
          ? recordBigint(value as string | number | bigint)
          : number(value as string | number | bigint),
    ]),
  ) as MachineDayRow
}

const bounds = (hours: 24 | 48 | 168 | 720, now: number) => ({
  from: new Date(now - hours * 3_600_000).toISOString(),
  to: new Date(now).toISOString(),
})

async function windowFacts(databaseUrl: SQL, identity: TaskIdentity, from: string, to: string) {
  return withHostedTenant(databaseUrl, identity, async (tx) => {
    const windowRows = rows<RawWindow>(
      await tx`
      SELECT i.space_id, s.name AS space_name, i.task_key, i.project_name AS project,
        i.task_id AS task_record_id, i.source, i.agent, i.job,
        i.start_at, i.end_at, i.claude_tokens, i.vendor_tokens, i.vendor_cost_usd, i.open,
        t.project AS task_project, t.title AS task_title, t.status AS task_status,
        t.status_category AS task_status_category, t.source AS task_source,
        t.updated_at AS task_updated_at, t.closed_at AS task_closed_at
      FROM hub_interval i JOIN space s ON s.id=i.space_id LEFT JOIN hub_task t
        ON t.id=i.task_id AND t.space_id=i.space_id AND t.deleted_at IS NULL
      WHERE i.end_at >= ${from}::timestamptz
        AND i.start_at < ${to}::timestamptz ORDER BY i.start_at`,
    )
    const completed = rows<{
      space_id: string
      task_record_id: string
      key: string
      project: string
      title: string | null
      at: SqlTime
      to_status: string
    }>(
      await tx`
      SELECT e.space_id,t.id::text AS task_record_id,t.key,t.project,t.title,e.at,e.to_status FROM hub_task_status_event e
      JOIN hub_task t ON ${hostedTaskJoin(tx, HOSTED_STATUS_EVENT_TABLE, 'e')}
      WHERE e.deleted_at IS NULL AND t.deleted_at IS NULL
        AND e.at >= ${from}::timestamptz AND e.at < ${to}::timestamptz AND e.to_status='done'
      ORDER BY e.at DESC`,
    )
    const dayRows = combineMachineDays(
      rows<Record<string, unknown>>(
        await tx`
      SELECT day,claude_tokens,cache_read,messages,tasks,canon_tokens,other_tokens,commits,files,
        lines_product,lines_test,lines_docs,lines_config,lines_generated,collected_at FROM hub_day`,
      ).map(hostedDayRow),
    )
    const since = new Date(new Date(to).getTime() - 14 * 86_400_000).toISOString().slice(0, 10)
    const windowDays = dayRows.filter((row) => row.day >= since)
    return {
      intervals: windowRows.map(windowInterval),
      completed: completed.map((row): CompletedRow => ({ ...row, at: iso(row.at)! })),
      collectedAt: dayRows.reduce<string | null>(
        (latest, row) => (!latest || row.collected_at > latest ? row.collected_at : latest),
        null,
      ),
      tasksShipped: windowDays.reduce((total, row) => total + row.tasks, 0),
    }
  })
}

function strip(
  intervals: WindowIntervalRow[],
  tasks: ReturnType<typeof projectTasksInWindow>,
  hours: number,
  to: string,
  collectedAt: string | null,
  tasksShipped: number,
) {
  const activeAgents = [...new Set(tasks.flatMap((task) => task.activeAgents))]
  const toMs = new Date(to).getTime()
  return {
    window: `${hours}h`,
    collectedAt,
    servingSince: HOSTED_STARTED_AT,
    collector: null,
    engaged: human(
      engagedMs(
        intervals.map((row) => ({
          start: new Date(row.start_at).getTime(),
          end: Math.min(row.open ? toMs : new Date(row.end_at).getTime(), toMs),
        })),
      ),
    ),
    activeAgents,
    tasksShipped,
    counts: {
      flight: tasks.filter(
        (task) =>
          task.key && (task.workingNow || ['active', 'review'].includes(task.statusCategory ?? '')),
      ).length,
      done: tasks.filter((task) => task.key && task.statusCategory === 'done').length,
      runs: intervals.filter(
        (row) =>
          row.source === 'orch' && row.start_at >= new Date(toMs - hours * 3_600_000).toISOString(),
      ).length,
    },
  }
}

export async function hostedFlightDone(
  databaseUrl: SQL,
  identity: TaskIdentity,
  input: {
    name: 'flight' | 'done'
    hours: 24 | 48 | 168 | 720
    filters: { agent: string; project: string; source: string }
    projects: ProjectInput[]
  },
  now = Date.now(),
) {
  const { from, to } = bounds(input.hours, now)
  const facts = await windowFacts(databaseUrl, identity, from, to)
  const projectRows = projectsOf(input.projects)
  const tasks = projectTasksInWindow(facts.intervals, projectRows, now)
  return {
    ...strip(facts.intervals, tasks, input.hours, to, facts.collectedAt, facts.tasksShipped),
    view: input.name,
    data: projectFlightDone({
      name: input.name,
      tasks,
      completed: facts.completed,
      intervals: facts.intervals,
      filters: input.filters,
      projects: projectRows,
      now,
    }),
  }
}

export async function hostedBoard(
  databaseUrl: SQL,
  identity: TaskIdentity,
  input: {
    hours: 24 | 48 | 168 | 720
    filters: { agent: string; project: string; source: string }
    projects: ProjectInput[]
  },
) {
  const now = Date.now()
  const { from, to } = bounds(input.hours, now)
  const facts = await windowFacts(databaseUrl, identity, from, to)
  const projectRows = projectsOf(input.projects)
  const tasks = projectTasksInWindow(facts.intervals, projectRows, now)
  const since = boardRecentSince(now)
  const board = await withHostedTenant(databaseUrl, identity, async (tx) => {
    const sourceRows = rows<
      Omit<BoardSourceRow, 'updated_at' | 'last_seen' | 'closed_at'> & {
        updated_at: SqlTime | null
        last_seen: SqlTime
        closed_at: SqlTime | null
      }
    >(
      await tx`
      SELECT t.id::text AS record_id,t.space_id,s.name AS space_name,t.key,t.project,t.title,t.assignee,t.status,
        t.status_category,t.source,t.updated_at,t.last_seen,t.closed_at
      FROM hub_task t JOIN space s ON s.id=t.space_id WHERE t.deleted_at IS NULL`,
    )
    const live = rows<{ task_id: string }>(
      await tx`
      SELECT DISTINCT task_id FROM hub_interval
      WHERE open=1 AND task_id IS NOT NULL`,
    )
    const recent = rows<{ task_id: string }>(
      await tx`
      SELECT DISTINCT task_id FROM hub_interval
      WHERE task_id IS NOT NULL AND start_at >= ${since}::timestamptz`,
    )
    return projectBoard({
      rows: sourceRows.map((row) => ({
        ...row,
        updated_at: iso(row.updated_at),
        last_seen: iso(row.last_seen)!,
        closed_at: iso(row.closed_at),
      })),
      recentKeys: recent.map((row) => row.task_id),
      liveKeys: live.map((row) => row.task_id),
      projects: projectRows,
      cap: 250,
      since,
      filters: input.filters,
    })
  })
  const strings = (values: (string | null | undefined)[]) =>
    [...new Set(values.filter((value): value is string => Boolean(value)))].sort()
  const { sourceFacetProjects, ...page } = board
  return {
    ...strip(facts.intervals, tasks, input.hours, to, facts.collectedAt, facts.tasksShipped),
    view: 'board' as const,
    data: {
      ...page,
      scoped: Boolean(input.filters.project || input.filters.source),
      filters: input.filters,
      matched: page.cards.length,
      facets: {
        agents: [] as string[],
        projects: strings([
          ...input.projects.map((item) => item.name),
          ...Object.keys(page.totals.project),
        ]),
        sources: strings(['hub', ...sourceFacetProjects]),
      },
    },
  }
}

export async function hostedTaskDetail(
  databaseUrl: SQL,
  identity: TaskIdentity,
  key: string,
  spaceId = identity.spaceId,
): Promise<TaskDetail | null> {
  return withHostedTenant(databaseUrl, identity, async (tx) => {
    const task = z.array(hostedTaskRowSchema).parse(
      await tx`
      SELECT t.*,s.name AS space_name FROM hub_task t JOIN space s ON s.id=t.space_id
      WHERE t.space_id=${spaceId}::uuid AND key=${key}
        AND deleted_at IS NULL`,
    )[0]
    if (!task) return null
    const comments = z.array(hostedCommentRowSchema).parse(
      await tx`
      SELECT c.id,c.body,c.created_at,c.updated_at,c.actor_user_id,c.actor_name,c.agent FROM hub_task_comment c JOIN hub_task t ON ${hostedTaskJoin(tx, HOSTED_COMMENT_TABLE, 'c')}
        WHERE t.id=${String(task.id)}::uuid AND c.space_id=${spaceId}::uuid
        AND c.deleted_at IS NULL ORDER BY c.created_at,c.id`,
    )
    const documents = z.array(hostedDocumentRowSchema).parse(
      await tx`
      SELECT d.id,d.number,d.role,d.title,d.body,d.version,d.created_at,d.updated_at
      FROM hub_task_document d JOIN hub_task t ON ${hostedTaskJoin(tx, HOSTED_DOCUMENT_TABLE, 'd')}
      WHERE t.id=${String(task.id)}::uuid AND d.space_id=${spaceId}::uuid AND d.deleted_at IS NULL
      ORDER BY d.number`,
    )
    const statusHistory = z.array(hostedStatusEventRowSchema).parse(
      await tx`
      SELECT e.id,e.at,e.from_status,e.to_status,e.actor_name,e.agent FROM hub_task_status_event e
      JOIN hub_task t ON ${hostedTaskJoin(tx, HOSTED_STATUS_EVENT_TABLE, 'e')}
      WHERE t.id=${String(task.id)}::uuid AND e.space_id=${spaceId}::uuid AND e.deleted_at IS NULL
      ORDER BY e.at,e.id`,
    )
    const intervals = parseHostedIntervalRows(
      await tx`
      SELECT id::text,task_key,project_name AS project,source,agent,job,start_at,end_at,claude_tokens,
        vendor_tokens,vendor_cost_usd,open,user_id FROM hub_interval
      WHERE space_id=${spaceId}::uuid AND task_id=${String(task.id)}::uuid ORDER BY start_at DESC`,
    )
    return hostedTaskDetailFromRows(
      hostedDetailRows(task, comments, documents, statusHistory, intervals, key),
      identity.userId,
    )
  })
}

function hostedDetailRows(
  task: z.infer<typeof hostedTaskRowSchema>,
  comments: z.infer<typeof hostedCommentRowSchema>[],
  documents: z.infer<typeof hostedDocumentRowSchema>[],
  statusHistory: z.infer<typeof hostedStatusEventRowSchema>[],
  intervals: z.infer<typeof hostedIntervalRowSchema>[],
  key: string,
): HostedTaskDetailRows {
  const shapedTask: HostedTaskDetailRows['task'] = {
    record_id: task.id,
    id: task.id,
    key: task.key,
    project: task.project,
    title: task.title,
    status: task.status,
    status_category: task.status_category,
    parent_key: task.parent_key,
    body: task.body,
    assignee: task.assignee,
    source: task.source,
    source_protocol: null,
    updated_at: iso(task.updated_at),
    space_name: task.space_name,
  }
  const shapedIntervals: HostedTaskDetailRows['runs'] = intervals.map((row) => ({
    id: row.id,
    source: row.source,
    agent: row.agent,
    job: row.job,
    start_at: iso(row.start_at)!,
    end_at: iso(row.end_at)!,
    open: row.open,
  }))
  const firstRecorded = intervals.reduce<string | null>((first, row) => {
    const value = iso(row.start_at)!
    return first === null || value < first ? value : first
  }, null)
  const from = firstRecorded ?? iso(task.first_seen)!
  const closedAt = task.closed_at ? new Date(task.closed_at).getTime() : null
  const to = new Date(closedAt === null ? Date.now() : closedAt + 1).toISOString()
  const measureIntervals: MeasureInterval[] = intervals.map((row) => ({
    source: row.source,
    startAt: iso(row.start_at)!,
    endAt: iso(row.end_at)!,
    open: row.open,
    userId: row.user_id,
    taskId: task.id,
    taskKey: key,
    project: task.project,
    vendorTokens: row.vendor_tokens,
    vendorCostUsd: row.vendor_cost_usd == null ? null : Number(row.vendor_cost_usd),
  }))
  const measureEvents: MeasureStatusEvent[] =
    closedAt === null
      ? []
      : statusHistory.map((row) => ({
          taskId: String(shapedTask.id),
          taskKey: key,
          project: String(shapedTask.project),
          at: iso(row.at as SqlTime)!,
          toStatus: String(row.to_status),
        }))
  return {
    task: shapedTask,
    comments: comments.map((comment) => ({
      id: comment.id,
      body: comment.body,
      created_at: iso(comment.created_at)!,
      updated_at: iso(comment.updated_at),
      actor_user_id: comment.actor_user_id,
      actor_name: comment.actor_name,
      agent: comment.agent,
    })),
    documents: documents.map((document) => ({
      id: document.id,
      number: document.number,
      label: formatTaskDocumentLabel(key, document.number),
      role: document.role,
      title: document.title,
      body: document.body,
      version: document.version,
      created_at: iso(document.created_at)!,
      updated_at: iso(document.updated_at)!,
    })),
    statusEvents: statusHistory.map((event) => ({
      id: event.id,
      at: iso(event.at)!,
      from_status: event.from_status,
      to_status: event.to_status,
      actor_name: event.actor_name,
      agent: event.agent,
    })),
    runs: shapedIntervals,
    measures: computeMeasures(
      { intervals: measureIntervals, events: measureEvents },
      { from, to },
      { kind: 'space' },
    ),
    measureCoverage: { hasRecordedTime: intervals.length > 0, from, to },
  }
}

export async function hostedNotes(
  databaseUrl: SQL,
  identity: TaskIdentity,
  input: { project?: string; stale: boolean },
) {
  return withHostedTenant(databaseUrl, identity, async (tx) => {
    type HostedNoteView = {
      id: string
      space_id: string
      space_name: string
      number: string | number
      project: string
      text: string
      area: string | null
      anchors: string
      sightings: string | number
      created_at: SqlTime
      last_seen_at: SqlTime
      stale_at: SqlTime | null
      stale_reason: string | null
      promoted_task: string | null
    }
    const noteRows = rows<HostedNoteView>(
      await tx`SELECT n.id,n.space_id,s.name AS space_name,n.number,n.project,n.text,n.area,
        n.anchors,n.sightings,n.created_at,n.last_seen_at,n.stale_at,n.stale_reason,n.promoted_task
        FROM hub_note n JOIN space s ON s.id=n.space_id
        WHERE n.deleted_at IS NULL
          AND (${input.project ?? null}::text IS NULL OR project=${input.project ?? null})
          AND (${input.stale}::boolean = (stale_at IS NOT NULL))
        ORDER BY last_seen_at DESC,number DESC`,
    )
    const acknowledgements = rows<{
      space_id: string
      note_id: string
      session_id: string
      acknowledged_at: SqlTime
      sightings: string | number
    }>(
      await tx`SELECT a.space_id,a.note_id,a.session_id,a.acknowledged_at,a.sightings FROM hub_note_acknowledgement a
        JOIN hub_note n ON n.space_id=a.space_id AND n.id=a.note_id AND n.deleted_at IS NULL
        WHERE a.deleted_at IS NULL
        ORDER BY a.acknowledged_at DESC`,
    )
    return {
      notes: noteRows.map((row) => ({
        id: row.id,
        number: recordBigint(row.number),
        label: formatNoteLabel(row.project, recordBigint(row.number)),
        space_id: row.space_id,
        space_name: row.space_name,
        project: row.project,
        text: row.text,
        area: row.area,
        anchors: JSON.parse(row.anchors) as {
          cwd: string
          files: { path: string; line: number }[]
        }[],
        sightings: number(row.sightings),
        created_at: iso(row.created_at)!,
        last_seen_at: iso(row.last_seen_at)!,
        stale_at: iso(row.stale_at),
        stale_reason: row.stale_reason,
        promoted_task: row.promoted_task,
      })),
      acknowledgements: acknowledgements.map((row) => ({
        space_id: row.space_id,
        note_id: row.note_id,
        session_id: row.session_id,
        acknowledged_at: iso(row.acknowledged_at)!,
        sightings: number(row.sightings),
      })),
    }
  })
}

async function hostedCostFacts(
  databaseUrl: SQL,
  identity: TaskIdentity,
  windowDays: number,
  now = Date.now(),
) {
  const since = new Date(now - windowDays * 86_400_000).toISOString().slice(0, 10)
  return withHostedTenant(databaseUrl, identity, async (tx) => {
    const dayRows = rows<Record<string, unknown>>(
      await tx`SELECT day,claude_tokens,cache_read,messages,tasks,canon_tokens,other_tokens,commits,
        files,lines_product,lines_test,lines_docs,lines_config,lines_generated,collected_at
        FROM hub_day WHERE space_id=${identity.spaceId}::uuid
        AND day >= ${since} ORDER BY day`,
    ).map(hostedDayRow)
    const intervals = rows<{ start_at: SqlTime; end_at: SqlTime; open: string | number }>(
      await tx`SELECT start_at,end_at,open FROM hub_interval WHERE space_id=${identity.spaceId}::uuid
        AND end_at >= ${`${since}T00:00:00.000Z`}::timestamptz ORDER BY start_at`,
    ).map(
      (row): DayIntervalRow => ({
        start_at: iso(row.start_at)!,
        end_at: iso(row.end_at)!,
        open: number(row.open),
      }),
    )
    return { now, since, dayRows: combineMachineDays(dayRows), intervals }
  })
}

export async function hostedRatio(
  databaseUrl: SQL,
  identity: TaskIdentity,
  windowDays = 14,
  now = Date.now(),
) {
  const facts = await hostedCostFacts(databaseUrl, identity, windowDays, now)
  return projectRatioSummary(facts.dayRows, facts.intervals, facts.now)
}

export async function hostedSpend(
  databaseUrl: SQL,
  identity: TaskIdentity,
  windowDays = 14,
  now = Date.now(),
) {
  const facts = await hostedCostFacts(databaseUrl, identity, windowDays, now)
  const summary = projectRatioSummary(facts.dayRows, facts.intervals, facts.now)
  const from =
    summary.days.find((day) => !day.excluded)?.day ?? new Date(facts.now).toISOString().slice(0, 10)
  const vendors = await withHostedTenant(databaseUrl, identity, async (tx) =>
    rows<{ agent: string; tokens: string | number; cost: string | number }>(
      await tx`SELECT agent,SUM(vendor_tokens) tokens,SUM(COALESCE(vendor_cost_usd,0)) cost
      FROM hub_interval WHERE space_id=${identity.spaceId}::uuid AND source='orch' AND agent IS NOT NULL
      AND start_at >= ${`${from}T00:00:00.000Z`}::timestamptz AND start_at < ${new Date(facts.now).toISOString()}::timestamptz
      GROUP BY agent HAVING SUM(vendor_tokens) > 0 ORDER BY SUM(vendor_tokens) DESC`,
    ).map((row) => ({
      agent: row.agent,
      tokens: recordBigint(row.tokens),
      cost: number(row.cost),
    })),
  )
  return projectSpendGrid(summary, vendors, facts.intervals, facts.now)
}

export async function hostedSettings(databaseUrl: SQL, identity: TaskIdentity, projects: string[]) {
  return withHostedTenant(databaseUrl, identity, async (tx) => {
    const sends = rows<{
      at: SqlTime
      window: string
      recipients: string
      projects: string
      items: string | number
      status: string
      error: string | null
      test: string | number
      recipient_details: { user_id: string | null; name: string; email: string }[]
    }>(
      await tx`
      SELECT at,"window",recipients,projects,items,status,error,test,
      COALESCE((SELECT json_agg(json_build_object('user_id',r.user_id,'name',r.name,'email',r.email)
        ORDER BY r.created_at,r.id) FROM hub_send_recipient r WHERE r.send_id=hub_send.id),'[]')
        AS recipient_details
      FROM hub_send
      WHERE space_id=${identity.spaceId}::uuid ORDER BY at DESC LIMIT 8`,
    )
    const members = rows<{ user_id: string; name: string; email: string; role: string }>(
      await tx`SELECT m.user_id,u.name,u.email,m.role FROM membership m JOIN "user" u ON u.id=m.user_id
      WHERE m.space_id=${identity.spaceId}::uuid ORDER BY lower(u.name),lower(u.email),u.id`,
    )
    const manageableProjects = rows<{
      id: string
      name: string
      space_id: string
      space_name: string
    }>(
      await tx`SELECT p.id,p.name,p.space_id,s.name AS space_name
      FROM project p JOIN space s ON s.id=p.space_id
      JOIN membership m ON m.space_id=p.space_id AND m.user_id=${identity.userId}::uuid
      WHERE m.role IN ('owner','admin') AND p.retired_at IS NULL
      ORDER BY lower(s.name),lower(p.name),p.id`,
    )
    const spaceProjects = rows<{ id: string; name: string }>(
      await tx`SELECT id,name FROM project
      WHERE space_id=${identity.spaceId}::uuid AND retired_at IS NULL
      ORDER BY lower(name),id`,
    )
    const personal = rows<{ personal_space_id: string | null }>(
      await tx`SELECT personal_space_id FROM "user" WHERE id=${identity.userId}::uuid`,
    )[0]
    return {
      allProjects: projects,
      spaceId: identity.spaceId,
      spaceProjects,
      members: members.map(({ role: _, ...member }) => member),
      callerRole: members.find((member) => member.user_id === identity.userId)?.role ?? 'member',
      isPersonalSpace: personal?.personal_space_id === identity.spaceId,
      manageableProjects,
      sends: sends.map((row) => ({
        ...row,
        at: iso(row.at)!,
        items: number(row.items),
        test: Boolean(number(row.test)),
      })),
      subscriptions: await selectHostedReportSubscriptions(tx, identity.spaceId),
    }
  })
}
