// concern: workflow cursor command target
/** Resolves positional command identity from an optional already-persisted cursor. */

import type { Database } from 'bun:sqlite'
import { flagValue } from '../cli/args.ts'
import { db } from '../database/db.ts'
import { workflowArgs } from './workflow-command-arguments.ts'
import { workflowKeyOf } from './workflow-cursor-arguments.ts'
import {
  resolveWorkflowCursorContext,
  resolveOptionalWorkflowCursorMode,
  type SelectableCursorRow,
  selectWorkflowCommandCursor,
  type WorkflowCursorContext,
} from './workflow-cursor-selection.ts'
import type { HubTaskLookup } from './workflow-task-reference.ts'

export async function cursorCommandTarget(
  argv: string[],
  cursor: number | undefined,
  context: WorkflowCursorContext,
  caller: string,
  hasStep = false,
  database: Database = db(),
  lookup?: HubTaskLookup,
): Promise<{
  project: string
  workflow: string
  step?: string
  selectedRow?: SelectableCursorRow
}> {
  const project = flagValue(argv, 'project')
  const tail = argv.slice(2)
  const flagIndex = tail.findIndex((value) => value.startsWith('--'))
  const positionals = flagIndex < 0 ? tail : tail.slice(0, flagIndex)
  const [suppliedWorkflow, suppliedStep] = hasStep
    ? positionals.length > 1
      ? positionals
      : [undefined, positionals[0]]
    : [positionals[0], undefined]
  let step = suppliedStep
  if (cursor !== undefined) {
    const row = (await selectWorkflowCommandCursor(
      { project, workflow: suppliedWorkflow },
      cursor,
      context,
      database,
    ))!
    if (hasStep && (!suppliedStep || (!suppliedWorkflow && suppliedStep === row.workflow_slug)))
      step = row.step_slug
    return { project: row.project, workflow: row.workflow_slug, step, selectedRow: row }
  }
  if (!project) throw new Error('--project is required without --cursor')
  if (!suppliedWorkflow) throw new Error('workflow slug is required without --cursor')
  if (hasStep && !step) throw new Error(`${caller} requires a step slug or position`)
  const args = workflowArgs(argv)
  const resolvedContext = await resolveWorkflowCursorContext(project, args, context, lookup)
  const mode = await resolveOptionalWorkflowCursorMode({
    slug: suppliedWorkflow,
    project,
    requested: flagValue(argv, 'mode'),
    args,
    context: resolvedContext,
    caller,
    remedy: 'pass --mode <slug>',
    database,
  })
  const key = workflowKeyOf(args)
  const selectedRow = mode
    ? ((await selectWorkflowCommandCursor(
        { project, workflow: suppliedWorkflow, mode, ...(key ? { key } : {}) },
        undefined,
        resolvedContext,
        database,
      )) ?? undefined)
    : undefined
  return { project, workflow: suppliedWorkflow, step, selectedRow }
}
