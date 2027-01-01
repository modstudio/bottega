// concern: CLI adapter for workflow back
import { PLATFORM_SLUG } from '../../../shared/brand.ts'
import { db } from '../database/db.ts'
import { checkCommandProjectSpace } from '../record/record-command-space.ts'
import { openSessionFlowsInRegisteredProjects } from './current-flow.ts'
import { returnAndServeWorkflowFlow } from './workflow-back.ts'
import { positive } from './workflow-command-arguments.ts'
import { workflowCursorProject } from './workflow-cursor-project.ts'
import { cliWorkflowCursorContext, selectByHandle } from './workflow-cursor-selection.ts'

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
    ? (await openSessionFlowsInRegisteredProjects(database, session, project)).filter(
        ({ flow }) => flow,
      )
    : []
  if (rows.length === 1) return selectByHandle(rows[0]!.number, { project }, database, true)
  const condition = rows.length ? 'Several flows match' : 'No open flow is held by this session'
  throw new Error(
    `${condition}; find a flow with ${PLATFORM_SLUG} workflow cursors --project ${project}, then pass --cursor`,
  )
}

export async function workflowBackCommand(
  step: string,
  options: { reason?: string; cursor?: string; project?: string },
  print: (value: unknown, line: string) => void,
) {
  const context = cliWorkflowCursorContext()
  const d = db()
  const row = await backCommandRow(options, context.session, d)
  const { value, text } = await returnAndServeWorkflowFlow(row, step, options.reason, context, d)
  print(value, text)
}
