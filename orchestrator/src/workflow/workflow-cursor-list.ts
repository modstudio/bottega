// concern: workflow cursor listing
/** Lists cursors with their next step and unresolved floor obligations. */

import type { Database } from 'bun:sqlite'
import { db } from '../database/db.ts'
import { projectAt } from '../project/projects.ts'
import { isOpenStageState, TASK_FLOW_STAGE_STATES } from '../record/record-task-flow-contract.ts'
import { LIVE_RUN_STATUS_SQL } from '../run/run-status.ts'
import { keylessSessionFlows } from './current-flow.ts'
import { listedPinnedDefinition } from './flow-read-store.ts'
import {
  type TaskFlowListedStageRow as ListedCursorRow,
  taskFlowHandoffLinks,
  taskFlowReadStore,
} from './task-flow-store.ts'
import { cursorAutonomy } from './workflow-cursor-autonomy.ts'
import { expandedCursorArguments } from './workflow-cursor-change-arguments.ts'
import { renderWorkflowCursorLine, workflowCursorListCommand } from './workflow-cursor-format.ts'
import { workflowCursorProjectScope } from './workflow-cursor-selection.ts'
import type { WorkflowChangeTreeResolver } from './workflow-cursor-worktrees.ts'
import { openObligationFromRow } from './workflow-obligation-floor.ts'
import { storedStepPlan } from './workflow-step-plan.ts'
import { composeWorkflow } from './workflows.ts'

export type CursorListOptions = {
  session?: string
  all?: boolean
  project?: string
  cwd?: string
  spaceProjects?: ReadonlySet<string>
}

export type WorkflowCursorListRow = ListedCursorRow & {
  next_slug: string
  definition_missing?: boolean
  line: string
  live_runs: Array<{ number: number; record_id: string }>
}

/** The one workflow-owned read defining open keyless context holders for a session. */
export async function openKeylessCursorsForSession(
  session: string,
  d: Database = db(),
  spaceId?: string,
) {
  return keylessSessionFlows(d, session, spaceId)
}

export async function workflowCursorHandoffLinks(
  cursors: readonly Pick<WorkflowCursorListRow, 'record_id' | 'handed_off_from_record_id'>[],
  d: Database = db(),
) {
  const links = [
    ...cursors.map((cursor) => ({
      record_id: cursor.record_id,
      handed_off_from_record_id: cursor.handed_off_from_record_id,
    })),
    ...(await taskFlowHandoffLinks(
      taskFlowReadStore(d),
      cursors.flatMap((cursor) =>
        cursor.handed_off_from_record_id ? [cursor.handed_off_from_record_id] : [],
      ),
    )),
  ]
  return [...new Map(links.map((link) => [link.record_id, link])).values()]
}

/** Reads the run-owned live bindings for the selected workflow cursors. */
export function liveRunCursorIds(cursorRecordIds: readonly string[], d: Database = db()): string[] {
  if (!cursorRecordIds.length) return []
  const placeholders = cursorRecordIds.map(() => '?').join(',')
  return d
    .query<{ cursor_record_id: string }, string[]>(
      `SELECT DISTINCT cursor_record_id FROM run
       WHERE cursor_record_id IN (${placeholders}) AND status IN ${LIVE_RUN_STATUS_SQL}`,
    )
    .all(...cursorRecordIds)
    .map((row) => row.cursor_record_id)
}

async function listedCursorArguments(
  row: ListedCursorRow,
  d: Database,
  resolveChange?: WorkflowChangeTreeResolver,
) {
  const selection = {
    version: row.workflow_version,
    versionRecordId: row.workflow_version_record_id,
    catalogueVersion: row.catalogue_version,
    catalogueVersionRecordId: row.catalogue_version_record_id,
    stepPlan: storedStepPlan(row.step_plan),
  }
  const stored = JSON.parse(row.args)
  const expanded = await expandedCursorArguments({
    stored,
    workflow: row.workflow_slug,
    project: row.project,
    mode: row.mode_slug,
    database: d,
    selection,
    autonomy: cursorAutonomy(row),
    resolveChange,
  })
  return { expanded, selection }
}

function renderListedFlow(
  row: ListedCursorRow,
  database: Database,
  liveRuns: WorkflowCursorListRow['live_runs'],
): WorkflowCursorListRow {
  const flow = row.listed_flow!
  const definition = listedPinnedDefinition(flow.change, row.project, database)
  const ordinal = definition?.steps.findIndex(({ slug }) => slug === row.step_slug) ?? -1
  const position = ordinal >= 0 ? `step ${ordinal + 1}/${definition!.steps.length}` : ''
  const next = isOpenStageState(row.state) ? definition?.steps[ordinal + 1]?.slug : undefined
  const nextSlug = ordinal >= 0 ? (next ?? 'finished') : ''
  const obligations = flow.obligations
    .map((item) => `${item.id}(${item.stepSlug}:${item.floor})`)
    .join(',')
  const line = [
    `flow ${row.id} ${row.workflow_slug} ${row.mode_slug} ${row.workflow_key || 'unassigned'} ${row.project}`,
    position,
    row.step_slug,
    row.state,
    row.session_id ? `session ${row.session_id}` : '',
    definition
      ? nextSlug
        ? `next: ${nextSlug}`
        : ''
      : `this machine does not hold workflow version ${row.workflow_version}`,
    obligations ? `obligations: ${obligations}` : '',
  ]
    .filter(Boolean)
    .join(' ')
  return {
    ...row,
    ordinal,
    total_steps: definition?.steps.length ?? 0,
    definition_missing: !definition,
    next_slug: nextSlug,
    line,
    live_runs: liveRuns,
  }
}

function readListedLiveRuns(d: Database, rows: readonly ListedCursorRow[]) {
  const liveRunsByCursor = new Map<string, Array<{ number: number; record_id: string }>>()
  if (rows.length) {
    const placeholders = rows.map(() => '?').join(',')
    const liveRuns = d
      .query<{ number: number; record_id: string; cursor_record_id: string }, string[]>(
        `SELECT number,record_id,cursor_record_id FROM run
         WHERE cursor_record_id IN (${placeholders}) AND status IN ${LIVE_RUN_STATUS_SQL}
         ORDER BY number`,
      )
      .all(...rows.map((row) => row.record_id))
    for (const run of liveRuns) {
      const current = liveRunsByCursor.get(run.cursor_record_id) ?? []
      current.push({ number: run.number, record_id: run.record_id })
      liveRunsByCursor.set(run.cursor_record_id, current)
    }
  }
  return liveRunsByCursor
}

export async function listWorkflowCursors(
  options: CursorListOptions = {},
  d: Database = db(),
  resolveChange?: WorkflowChangeTreeResolver,
): Promise<WorkflowCursorListRow[]> {
  const cwd = options.cwd ?? process.cwd()
  const cwdProject =
    options.all || options.project || options.session || options.spaceProjects
      ? undefined
      : projectAt(cwd)?.name
  const project = options.spaceProjects
    ? options.project
    : workflowCursorProjectScope(options, cwdProject, cwd)
  const store = taskFlowReadStore(d)
  const read = (name?: string) => {
    const selector = {
      ...(name ? { project: name } : {}),
      ...(options.session ? { sessionId: options.session } : {}),
    }
    return options.all
      ? store.listStages({ ...selector, states: TASK_FLOW_STAGE_STATES })
      : store.listOpenStages(selector)
  }
  const rows = options.spaceProjects
    ? (
        await Promise.all(
          [...options.spaceProjects].filter((name) => !project || project === name).map(read),
        )
      ).flat()
    : await read(project ?? undefined)
  const summaryIds = [
    ...new Set(
      rows
        .filter((row) => !row.listed_flow)
        .flatMap((row) => [row.record_id, row.handed_off_from_record_id].filter(Boolean)),
    ),
  ] as string[]
  const summaries = new Map(
    (await store.stageSummaries(summaryIds)).map((summary) => [summary.stage.record_id, summary]),
  )
  const liveRunsByCursor = readListedLiveRuns(d, rows)
  return await Promise.all(
    rows.map(async (row) => {
      if (row.listed_flow)
        return renderListedFlow(row, d, liveRunsByCursor.get(row.record_id) ?? [])
      const handedOffFrom = row.handed_off_from_record_id
        ? (summaries.get(row.handed_off_from_record_id)?.stage ?? null)
        : null
      const closed = !isOpenStageState(row.state)
      const expanded = closed ? null : await listedCursorArguments(row, d, resolveChange)
      const composition = closed
        ? null
        : composeWorkflow(
            row.workflow_slug,
            row.project,
            row.mode_slug,
            expanded!.expanded.args,
            d,
            expanded!.selection,
            cursorAutonomy(row),
            expanded!.expanded,
          )
      const summary = summaries.get(row.record_id)
      if (!closed && !summary)
        throw new Error(
          `workflow cursor ${row.project}#${row.id} was listed, but its stage summary could not be read; retry \`${workflowCursorListCommand}\``,
        )
      const open = closed ? [] : summary!.obligations.map(openObligationFromRow)
      const liveRuns = liveRunsByCursor.get(row.record_id) ?? []
      const listed = {
        ...row,
        next_slug: composition?.steps[row.ordinal + 1]?.slug ?? 'finished',
        obligations: open
          .map((item) => `${item.id}(${item.stepSlug}:${item.floorDefinition.kind})`)
          .join(','),
        handed_off_from_number: handedOffFrom?.id ?? null,
        handed_off_from_workflow: handedOffFrom?.workflow_slug ?? null,
        live_runs: liveRuns,
      }
      return { ...listed, line: renderWorkflowCursorLine(listed) }
    }),
  )
}
