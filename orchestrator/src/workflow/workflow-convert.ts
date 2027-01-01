// concern: preview and apply plan cursor conversions
import type { Database } from 'bun:sqlite'
import { PLATFORM_SLUG } from '../../../shared/brand.ts'
import { db } from '../database/db.ts'
import { checkCommandProjectSpace } from '../record/record-command-space.ts'
import type {
  LifecycleConversion,
  LifecycleConversionResult,
} from '../record/record-lifecycle-conversion-input.ts'
import { LIVE_RUN_STATUS_SQL } from '../run/run-status.ts'
import { openProjectFlowRows } from './current-flow.ts'
import { workflowStepOpen } from './flow-cursor-move.ts'
import { flowProjectClient } from './flow-cursor-store.ts'
import { advanceKindEntry, kindEntrySkips } from './flow-kind-steps.ts'
import { lookupProjectTasks } from './project-task-lookup.ts'
import type { TaskFlowStageCursorRow } from './task-flow-store-types.ts'
import { atPlannedStart } from './work-phase.ts'
import { composedKindEntry, entryFromEpic, projectTrialsFlows } from './workflow-compose-flow.ts'
import { closedStepsFromTrail } from './workflow-cursor-trail.ts'
import { composeWorkflow } from './workflows.ts'

type Target = Awaited<ReturnType<typeof flowProjectClient>>
type Plan = {
  cursor: TaskFlowStageCursorRow
  title: string
  request: LifecycleConversion
  result: LifecycleConversionResult
}
const drain =
  'Drain dispatch before applying. Running work on another machine is visible only there. List these plans on each machine before applying.'

function localRun(database: Database, cursorId: string) {
  return Boolean(
    database
      .query(
        `SELECT 1 FROM run WHERE cursor_record_id=? AND status IN ${LIVE_RUN_STATUS_SQL} LIMIT 1`,
      )
      .get(cursorId),
  )
}

function buildPin(plan: Plan, target: Target, database: Database) {
  const { cursor, request } = plan
  const raw = JSON.parse(cursor.args) as Record<string, string>
  const shape = composeWorkflow(
    'work',
    cursor.project,
    request.kind,
    { key: request.taskKey },
    database,
    { previewOnly: true },
  )
  const carriedArguments = {
    ...Object.fromEntries(
      shape.declaredArguments.flatMap(({ name }) =>
        raw[name] === undefined ? [] : [[name, raw[name]]],
      ),
    ),
    key: request.taskKey,
  }
  const closed = closedStepsFromTrail(cursor.closed)
  const entry = entryFromEpic(
    composedKindEntry(shape, request.kind, request.taskKey, target.project, database),
    { number: cursor.id, closed, legacy: 'plan' },
  )
  if (entry?.mode.steps[entry.ordinal]?.slug !== 'start')
    throw new Error('work has no start step; restore it with workflow import')
  const advance = advanceKindEntry(entry, closed)
  const now = new Date().toISOString()
  const skipped = kindEntrySkips(
    entry.shared,
    advance,
    request.taskKey,
    now,
    [],
    undefined,
    entry.inheritedFrom,
  )
  const trail = entry.shared.map(({ slug }, ordinal) => {
    const enabled = advanceKindEntry({ ...entry, ordinal }, closed).step.slug === slug
    const previous = closed.findLast((step) => step.slug === slug)
    const recorded = enabled || previous?.skipped ? previous : undefined
    return { ...(recorded ?? skipped[ordinal]!), n: ordinal + 1 }
  })
  return {
    workflowVersionId: shape.workflow.record_id,
    catalogueVersionId: shape.catalogue.record_id,
    arguments: carriedArguments,
    stepPlan: entry.stepPlan,
    stage: workflowStepOpen(cursor.record_id, advance.step, null, request.taskKey).stage,
    trail,
  }
}

async function lookupPlanTask(cursor: TaskFlowStageCursorRow) {
  const tasks = await lookupProjectTasks(cursor.project, [cursor.workflow_key])
  return tasks.find(({ key }) => key.toUpperCase() === cursor.workflow_key.toUpperCase())
}

async function listPlan(
  cursor: TaskFlowStageCursorRow,
  target: Target,
  database: Database,
): Promise<Plan> {
  const request: LifecycleConversion = {
    projectId: target.project.recordId,
    cursorId: cursor.record_id,
    revision: cursor.revision,
    workflow: cursor.workflow_slug,
    cursorTaskKey: cursor.workflow_key,
    taskKey: cursor.workflow_key,
    state: 'unknown',
    kind: 'feature',
    localRun: false,
    apply: false,
  }
  let title = ''
  try {
    const task = await lookupPlanTask(cursor)
    if (!task?.status_category) throw new Error('task state unavailable')
    title = task.title ?? ''
    request.taskKey = task.key
    request.state = task.status_category
    request.kind = task.has_children ? 'epic' : 'feature'
    request.localRun = localRun(database, cursor.record_id)
    const result = await target.client.convertLifecyclePlan(request, target.destination)
    return { cursor, title, request, result }
  } catch (error) {
    return {
      cursor,
      title,
      request,
      result: {
        action: 'failed',
        reason: `${String(error)}; rerun ${PLATFORM_SLUG} workflow convert --project ${cursor.project}`,
      },
    }
  }
}

function planLine(plan: ReturnType<typeof planRow>) {
  const action =
    plan.action === 'convert' ? `convert to work ${plan.kind}` : `${plan.action}: ${plan.reason}`
  return `${plan.number} ${plan.taskKey} ${plan.title} [${plan.state}] — ${action}`
}

function planRow(plan: Plan) {
  return {
    number: plan.cursor.id,
    taskKey: plan.request.taskKey,
    title: plan.title,
    state: plan.request.state,
    ...plan.result,
  }
}

async function applyPlan(plan: Plan, target: Target, database: Database) {
  const { request } = plan
  if (plan.result.action === 'skip' || plan.result.action === 'failed') return plan.result
  const task = await lookupPlanTask(plan.cursor)
  if (
    !task ||
    task.key !== request.taskKey ||
    task.status_category !== request.state ||
    (task.has_children ? 'epic' : 'feature') !== request.kind
  )
    return {
      action: 'failed' as const,
      reason: 'task state changed since listing; rerun workflow convert',
    }
  return target.client.convertLifecyclePlan(
    {
      ...request,
      localRun: localRun(database, request.cursorId),
      apply: true,
      ...(plan.result.action === 'convert' ? { pin: buildPin(plan, target, database) } : {}),
    },
    target.destination,
  )
}

export async function convertWorkflowPlans(
  options: { project: string; apply?: boolean; json?: boolean },
  database = db(),
) {
  const { project } = options
  await checkCommandProjectSpace(project)
  if (!projectTrialsFlows(project, database))
    throw new Error(
      `project ${project} does not open flows; run ${PLATFORM_SLUG} project list --json to check its settings`,
    )
  const target = await flowProjectClient(project, database)
  const cursors = await openProjectFlowRows(database, project)
  const plans: Plan[] = []
  for (const row of cursors) {
    if (
      !atPlannedStart({ workflow: row.workflow_slug, step: row.step_slug }) ||
      row.ordinal !== row.total_steps - 1
    )
      continue
    plans.push(await listPlan(row, target, database))
  }
  const listing = plans.map(planRow)
  console.log(
    options.json
      ? JSON.stringify({ notice: drain, plans: listing })
      : [drain, ...listing.map(planLine)].join('\n'),
  )
  let failed = false
  for (const plan of plans) {
    if (!options.apply) {
      failed ||= plan.result.action === 'failed'
      continue
    }
    try {
      const result = await applyPlan(plan, target, database)
      if (result.action === 'failed') failed = true
      if (result.action === 'failed' || result.action !== plan.result.action)
        console.error(planLine(planRow({ ...plan, result })))
    } catch (error) {
      failed = true
      console.error(
        `cursor ${plan.cursor.id}: ${String(error)}; rerun ${PLATFORM_SLUG} workflow convert --project ${project}`,
      )
    }
  }
  if (failed) process.exitCode = 1
}
