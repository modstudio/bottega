// concern: CLI adapter for workflow back
import { PLATFORM_SLUG } from '../../../shared/brand.ts'
import { db } from '../database/db.ts'
import { checkCommandProjectSpace } from '../record/record-command-space.ts'
import { openProjectFlowRows } from './current-flow.ts'
import { returnWorkflowFlow, workflowBackReason } from './workflow-back.ts'
import { positive } from './workflow-command-arguments.ts'
import { workflowCursorReference } from './workflow-cursor-format.ts'
import { workflowCursorProject } from './workflow-cursor-project.ts'
import { renderWorkflowAdvanceResult } from './workflow-cursor-result.ts'
import { cliWorkflowCursorContext, selectByHandle } from './workflow-cursor-selection.ts'
import { cursorComposition } from './workflow-cursor-serve.ts'
import type { CursorTrailEntry } from './workflow-cursor-trail.ts'

async function backCommandRow(
  options: { cursor?: string; project?: string },
  session: string | null | undefined,
  database: ReturnType<typeof db>,
) {
  const project = workflowCursorProject(options.project, process.cwd(), database)
  if (!project) throw new Error('run workflow back from a registered project or pass --project')
  await checkCommandProjectSpace(project)
  const cursor = positive(options.cursor, '--cursor')
  if (cursor !== undefined) return selectByHandle(cursor, { project }, database, true)
  const rows = session
    ? (await openProjectFlowRows(database, project)).filter(
        (row) => row.listed_flow && row.session_id === session,
      )
    : []
  if (rows.length === 1) return selectByHandle(rows[0]!.id, { project }, database, true)
  const condition = rows.length ? 'Several flows match' : 'No open flow is held by this session'
  throw new Error(
    `${condition}; find a flow with ${PLATFORM_SLUG} workflow cursors --project ${project}, then pass --cursor`,
  )
}

export async function workflowBackCommand(
  step: string,
  options: { reason?: string; cursor?: string; project?: string },
  log: (line: string) => void,
) {
  const reason = workflowBackReason(options.reason)
  const context = cliWorkflowCursorContext()
  const d = db()
  const row = await backCommandRow(options, context.session, d)
  const event = await returnWorkflowFlow(row, step, reason, context, d)
  log(
    `Flow ${row.id} returned from ${event.from.n}. ${event.from.slug} to ${event.to.n}. ${event.to.slug}: ${event.reason.replace(/\s+/g, ' ')}`,
  )
  try {
    const composition = await cursorComposition(row, d)
    const closed = [...(JSON.parse(row.closed) as CursorTrailEntry[]), event]
    log(
      await renderWorkflowAdvanceResult({
        row,
        composition,
        closed,
        advance: { ordinal: event.to.n - 1, skipped: [], requireRuling: false },
        slug: row.workflow_slug,
        project: row.project,
        mode: row.mode_slug,
        d,
      }),
    )
  } catch (error) {
    throw new Error(
      `flow ${row.id} returned but serving its step failed. Run ${PLATFORM_SLUG} workflow step${workflowCursorReference(row.id, row.project).cli}. ${String(error)}`,
    )
  }
}
