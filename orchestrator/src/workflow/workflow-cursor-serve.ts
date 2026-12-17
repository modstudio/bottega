// concern: workflow cursor serving
/** Resolves one served step and applies its hosted-first cursor transition. */

import type { Database } from 'bun:sqlite'
import { nowIso, writableDb, writeTransaction } from '../database/db.ts'
import { machineId } from '../record/machine-identity.ts'
import {
  taskFlowWriteTarget,
  writeHostedTaskFlow,
} from '../record/record-task-flow-write-client.ts'
import { taskFlowRequestId } from '../record/record-task-flow-write-contract.ts'
import type { AutonomyResolution, LiveCursorAutonomy } from './autonomy.ts'
import { taskFlowLocalStore } from './task-flow-store.ts'
import type { TaskFlowIntentInput } from './task-flow-store-types.ts'
import { type CommitCountPort, readCommitsPastLanding } from './workflow-compose-branch.ts'
import { selectWorkflowCursorForKeyAdoption } from './workflow-cursor-adoption.ts'
import { resolveCursorArguments, workflowKeyOf } from './workflow-cursor-arguments.ts'
import { cursorAutonomy } from './workflow-cursor-autonomy.ts'
import { insertWorkflowCursor, type ListWorkflowNotesPort } from './workflow-cursor-compose.ts'
import {
  boundChangeTreeLine,
  foreignCursorOwnerNotice,
  formatCursorOpened,
  formatCursorResumed,
} from './workflow-cursor-format.ts'
import { closeOpenWorkflowQuestion } from './workflow-cursor-mutation.ts'
import { refuseInvalidServe } from './workflow-cursor-result.ts'
import {
  findWorkflowCursor,
  readThroughWorkflowCursorContext,
  type SelectableCursorRow,
  selectUntouchedKeylessWorkflowCursor,
  type WorkflowCursorContext,
} from './workflow-cursor-selection.ts'
import { type CursorTrailEntry, isClosedStep } from './workflow-cursor-trail.ts'
import {
  cursorOwnerAfter,
  cursorValue,
  decideCursorCompositionInput,
  decideCursorStart,
  decideCursorTransition,
  stepPass,
  workflowCursorStepSuccessor,
} from './workflow-cursor-transition.ts'
import {
  type ExpandedCursorArguments,
  expandChangeBoundArguments,
  expandedCursorArguments,
  type WorkflowChangeTreeResolver,
} from './workflow-cursor-worktrees.ts'
import { resolveWorkflowStepReference } from './workflow-step-reference.ts'
import { followTaskCursorClaim } from './workflow-task-claim.ts'
import { linkResolvedWorkflowTask } from './workflow-task-linking.ts'
import { withWorkflowTextFacts } from './workflow-text.ts'
import { composeWorkflow, getWorkflowStep } from './workflows.ts'

type CursorRow = SelectableCursorRow

export async function cursorComposition(
  row: SelectableCursorRow,
  database: Database,
  live?: LiveCursorAutonomy,
  resolveChange?: WorkflowChangeTreeResolver,
) {
  const selection = {
    version: row.workflow_version,
    versionRecordId: row.workflow_version_record_id,
    catalogueVersion: row.catalogue_version,
    catalogueVersionRecordId: row.catalogue_version_record_id,
  }
  const stored = JSON.parse(row.args) as Record<string, string>
  const argumentShape = composeWorkflow(
    row.workflow_slug,
    row.project,
    row.mode_slug,
    expandChangeBoundArguments(stored, { branch: null, worktree: null }, new Set()),
    database,
    selection,
    cursorAutonomy(row, live),
  )
  const expanded = await expandedCursorArguments(
    stored,
    row.project,
    new Set(argumentShape.declaredArguments.map(({ name }) => name)),
    database,
    resolveChange,
  )
  return composeWorkflow(
    row.workflow_slug,
    row.project,
    row.mode_slug,
    expanded.args,
    database,
    selection,
    cursorAutonomy(row, live),
  )
}

async function expandedCompositionInput(
  input: ReturnType<typeof decideCursorCompositionInput>,
  row: CursorRow | null,
  slug: string,
  project: string,
  mode: string,
  database: Database,
  live: LiveCursorAutonomy | undefined,
  resolveChange: WorkflowChangeTreeResolver | undefined,
): Promise<ExpandedCursorArguments> {
  if (!(row && input.startDecision === 'reuse'))
    return { args: input.effectiveArgs, boundChange: null, missingTree: false }
  const shape = composeWorkflow(
    slug,
    project,
    mode,
    expandChangeBoundArguments(input.effectiveArgs, { branch: null, worktree: null }, new Set()),
    database,
    input.selection,
    cursorAutonomy(row, live),
  )
  return expandedCursorArguments(
    input.effectiveArgs,
    project,
    new Set(shape.declaredArguments.map(({ name }) => name)),
    database,
    resolveChange,
  )
}

async function prepareStepServe(
  slug: string,
  project: string,
  stepSlug: string,
  args: Record<string, string>,
  mode: string,
  context: WorkflowCursorContext,
  database: Database,
  autonomy: AutonomyResolution | undefined,
  cursor: number | undefined,
  live?: LiveCursorAutonomy,
  resolveChange?: WorkflowChangeTreeResolver,
) {
  const handled =
    cursor === undefined
      ? null
      : await findWorkflowCursor(project, slug, mode, args, context, database, cursor)
  const preliminary =
    handled && decideCursorStart(handled.state) === 'reuse'
      ? await cursorComposition(handled, database, live, resolveChange)
      : composeWorkflow(slug, project, mode, args, database, { mode }, autonomy)
  const preliminaryStepSlug = resolveWorkflowStepReference(stepSlug, [
    { mode, steps: preliminary.steps.map((step) => step.slug) },
  ])
  const openingKeyless =
    cursor === undefined &&
    !workflowKeyOf(args) &&
    preliminary.steps[0]?.slug === preliminaryStepSlug
  const candidate = openingKeyless
    ? ((await selectUntouchedKeylessWorkflowCursor(
        { project, workflow: slug, mode },
        context.session,
        database,
        context.taskFlowClient,
      )) as CursorRow | null)
    : (handled ?? (await findWorkflowCursor(project, slug, mode, args, context, database, cursor)))
  const row = handled ?? candidate
  const opensCursor = row === null
  const startDecision = decideCursorStart(row?.state ?? null)
  const resolvedArguments =
    row && startDecision === 'reuse' ? resolveCursorArguments(row, args, database) : null
  const compositionRow =
    row && resolvedArguments
      ? { ...row, args: resolvedArguments.encoded, closed: resolvedArguments.closed }
      : row
  const input = decideCursorCompositionInput(compositionRow, args, mode)
  const expanded = await expandedCompositionInput(
    input,
    row,
    slug,
    project,
    mode,
    database,
    live,
    resolveChange,
  )
  const composition = composeWorkflow(
    slug,
    project,
    mode,
    expanded.args,
    database,
    input.selection,
    row && input.startDecision === 'reuse' ? cursorAutonomy(row, live) : autonomy,
  )
  const resolvedStepSlug = resolveWorkflowStepReference(stepSlug, [
    { mode, steps: composition.steps.map((step) => step.slug) },
  ])
  const index = composition.steps.findIndex((step) => step.slug === resolvedStepSlug)
  if (index < 0) throw new Error(`workflow "${slug}" has no step "${resolvedStepSlug}"`)
  const requested = composition.steps[index]!
  return {
    row,
    opensCursor,
    composition,
    requested,
    index,
    input: { ...input, effectiveArgs: expanded.args },
    expanded,
    resolvedArguments,
  }
}

async function refreshStepServe(
  slug: string,
  project: string,
  stepSlug: string,
  args: Record<string, string>,
  mode: string,
  context: WorkflowCursorContext,
  database: Database,
  autonomy: AutonomyResolution | undefined,
  cursor: number | undefined,
  live: LiveCursorAutonomy | undefined,
  commitCount: CommitCountPort,
  listNotes?: ListWorkflowNotesPort,
  resolveChange?: WorkflowChangeTreeResolver,
) {
  let prepared = await prepareStepServe(
    slug,
    project,
    stepSlug,
    args,
    mode,
    context,
    database,
    autonomy,
    cursor,
    live,
    resolveChange,
  )
  if (prepared.index === 0 && prepared.row && decideCursorStart(prepared.row.state) === 'retire') {
    refuseMissingWorkflowArguments(prepared.composition)
    await insertWorkflowCursor(
      prepared.composition,
      context,
      database,
      autonomy,
      commitCount,
      false,
      undefined,
      listNotes,
    )
    prepared = await prepareStepServe(
      slug,
      project,
      stepSlug,
      args,
      mode,
      context,
      database,
      autonomy,
      cursor,
      live,
      resolveChange,
    )
  }
  return prepared
}

function refuseMissingWorkflowArguments(
  composition: ReturnType<typeof composeWorkflow>,
  expanded: ExpandedCursorArguments = {
    args: composition.arguments,
    boundChange: null,
    missingTree: false,
  },
): void {
  if (composition.needs.arguments)
    throw new Error(
      `missing required arguments: ${composition.needs.arguments.map(({ name }) => name).join(', ')}${boundChangeTreeLine(expanded, expanded.args.key)}`,
    )
}

const openWorkflowCursor = (
  composition: ReturnType<typeof composeWorkflow>,
  context: WorkflowCursorContext,
  database: Database,
  autonomy: AutonomyResolution | undefined,
  commitCount: CommitCountPort,
  listNotes?: ListWorkflowNotesPort,
) =>
  insertWorkflowCursor(
    composition,
    context,
    database,
    autonomy,
    commitCount,
    false,
    undefined,
    listNotes,
  )

function serveDecision(
  prepared: Awaited<ReturnType<typeof prepareStepServe>>,
  slug: string,
  mode: string,
  args: Record<string, string>,
) {
  const decision = decideCursorTransition(
    prepared.row
      ? cursorValue(prepared.row.ordinal, prepared.row.step_slug, prepared.row.state)
      : null,
    { kind: 'serve', ordinal: prepared.index, slug: prepared.requested.slug },
  )
  refuseInvalidServe(decision, prepared.row, prepared.composition, slug, mode, args)
  if (decision.action !== 'serve') throw new Error('invalid serve transition')
  return decision
}

async function applyServeTransition(
  row: CursorRow,
  decision: Extract<ReturnType<typeof decideCursorTransition>, { action: 'serve' }>,
  context: WorkflowCursorContext,
  database: Database,
  resolvedArguments: ReturnType<typeof resolveCursorArguments> | null,
): Promise<void> {
  const argumentsChanged =
    resolvedArguments !== null &&
    (resolvedArguments.encoded !== row.args || resolvedArguments.closed !== row.closed)
  if (!decision.move && !decision.resume && !argumentsChanged) return
  const at = nowIso()
  const payload: TaskFlowIntentInput<'stage-update'> = {
    requestId: taskFlowRequestId('stage-update', [row.record_id, String(row.revision)]),
    stages: [
      {
        id: row.record_id,
        expectedRevision: row.revision,
        values: {
          ...(decision.move || decision.resume
            ? {
                activeOrdinal: decision.ordinal,
                activeSlug: decision.slug,
                state: 'running' as const,
                question: null,
                sessionId: cursorOwnerAfter('serve', row.session_id, context.session),
                lastAdvancedMachineId: machineId(),
              }
            : {}),
          ...(argumentsChanged
            ? {
                arguments: resolvedArguments.args,
                closedStepNotes: JSON.parse(resolvedArguments.closed) as unknown[],
              }
            : {}),
          updatedAt: at,
        },
      },
    ],
  }
  const hosted = await writeHostedTaskFlow(
    'stage-update',
    payload,
    taskFlowWriteTarget(row.project, database),
    context.taskFlowClient,
  )
  if ((decision.move || decision.resume) && row.state === 'awaiting-ruling')
    await closeOpenWorkflowQuestion(row.record_id, 'advanced-without-ruling', at, database)
  writeTransaction(() => {
    const store = taskFlowLocalStore(database)
    const result = store.write('stage-update', payload, hosted)
    const revision = result.revisions[row.record_id]!
    row.revision = revision
    if (resolvedArguments) {
      row.args = resolvedArguments.encoded
      row.closed = resolvedArguments.closed
    }
    if (decision.move || decision.resume) {
      row.ordinal = decision.ordinal
      row.step_slug = decision.slug
      row.state = 'running'
    }
  }, database)
}

async function prepareWorkflowStepKeyAdoption(input: {
  slug: string
  project: string
  args: Record<string, string>
  mode: string
  context: WorkflowCursorContext
  database: Database
  cursor?: number
}) {
  const selected = await selectWorkflowCursorForKeyAdoption({
    project: input.project,
    workflow: input.slug,
    mode: input.mode,
    args: input.args,
    cursor: input.cursor,
    context: input.context,
    database: input.database,
  })
  if (selected.adopted)
    await followTaskCursorClaim({
      project: input.project,
      taskKey: workflowKeyOf(input.args),
      session: input.context.session,
      verb: 'compose',
      database: input.database,
    })
  return selected.adopted ? selected.row?.id : undefined
}

function serveNotices(input: {
  row: CursorRow
  session?: string | null
  opensCursor: boolean
  suppliedCursor?: number
  slug: string
  mode: string
  requested: { slug: string }
  requestedIndex: number
  decision: Extract<ReturnType<typeof decideCursorTransition>, { action: 'serve' }>
}): string {
  const openNotice = input.opensCursor
    ? formatCursorOpened({
        cursor: input.row.id,
        workflow: input.slug,
        mode: input.mode,
        key: input.row.workflow_key,
        step: 1,
        stepSlug: input.row.step_slug,
      })
    : !input.suppliedCursor && input.row.workflow_key
      ? formatCursorResumed({
          cursor: input.row.id,
          key: input.row.workflow_key,
          step: input.row.ordinal + 1,
          stepSlug: input.row.step_slug,
        })
      : undefined
  const redirectNotice =
    input.decision.slug !== input.requested.slug
      ? `Requested step ${input.requestedIndex + 1} ${input.requested.slug}; serving active step ${input.decision.ordinal + 1} ${input.decision.slug}.`
      : undefined
  return [openNotice, redirectNotice, foreignCursorOwnerNotice(input.row, input.session)]
    .filter(Boolean)
    .join('\n')
}

async function servedWorkflowStep(
  prepared: Awaited<ReturnType<typeof refreshStepServe>>,
  row: CursorRow,
  decision: Extract<ReturnType<typeof decideCursorTransition>, { action: 'serve' }>,
  live: LiveCursorAutonomy | undefined,
  context: WorkflowCursorContext,
  database: Database,
) {
  return withWorkflowTextFacts(
    await getWorkflowStep(
      prepared.composition.workflow.slug,
      prepared.composition.project,
      decision.slug,
      prepared.input.effectiveArgs,
      database,
      prepared.input.selection,
      cursorAutonomy(row, live),
      prepared.expanded,
    ),
    row.record_id,
    database,
    context.taskFlowClient,
  )
}

async function serveWorkflowStepWithCursor(
  slug: string,
  project: string,
  stepSlug: string,
  args: Record<string, string>,
  mode: string,
  context: WorkflowCursorContext,
  database: Database = writableDb(),
  autonomy?: AutonomyResolution,
  cursor?: number,
  live?: LiveCursorAutonomy,
  commitCount: CommitCountPort = readCommitsPastLanding,
  listNotes?: ListWorkflowNotesPort,
  resolveChange?: WorkflowChangeTreeResolver,
) {
  await readThroughWorkflowCursorContext(project, context, database)
  await linkResolvedWorkflowTask(project, context, database)
  const selectedCursor = await prepareWorkflowStepKeyAdoption({
    slug,
    project,
    mode,
    args,
    cursor,
    context,
    database,
  })
  const preparedCursor = selectedCursor ?? cursor
  let prepared = await prepareStepServe(
    slug,
    project,
    stepSlug,
    args,
    mode,
    context,
    database,
    autonomy,
    preparedCursor,
    live,
    resolveChange,
  )
  if (!(prepared.index === 0 && prepared.row && decideCursorStart(prepared.row.state) === 'retire'))
    serveDecision(prepared, slug, mode, args)
  prepared = await refreshStepServe(
    slug,
    project,
    stepSlug,
    args,
    mode,
    context,
    database,
    autonomy,
    preparedCursor,
    live,
    commitCount,
    listNotes,
    resolveChange,
  )
  let { row } = prepared
  const { opensCursor, composition, requested, index, resolvedArguments, expanded } = prepared
  const decision = serveDecision(prepared, slug, mode, args)
  if (!row) {
    refuseMissingWorkflowArguments(composition, expanded)
    row = await openWorkflowCursor(composition, context, database, autonomy, commitCount, listNotes)
  }
  await applyServeTransition(row, decision, context, database, resolvedArguments)
  const served = await servedWorkflowStep(prepared, row, decision, live, context, database)
  const flow = (JSON.parse(row.closed) as CursorTrailEntry[]).filter(isClosedStep)
  return {
    ...served,
    next: workflowCursorStepSuccessor(composition.steps, flow, decision.ordinal),
    cursor: row.id,
    flow,
    pass: stepPass(flow, composition.steps, decision.ordinal),
    notice: serveNotices({
      row,
      session: context.session,
      opensCursor,
      suppliedCursor: cursor,
      slug,
      mode,
      requested,
      requestedIndex: index,
      decision,
    }),
  }
}

export async function getWorkflowStepWithCursor(
  slug: string,
  project: string,
  stepSlug: string,
  args: Record<string, string>,
  mode: string,
  context: WorkflowCursorContext,
  database: Database = writableDb(),
  live: LiveCursorAutonomy,
  cursor?: number,
  commitCount: CommitCountPort = readCommitsPastLanding,
  listNotes?: ListWorkflowNotesPort,
  resolveChange?: WorkflowChangeTreeResolver,
) {
  return serveWorkflowStepWithCursor(
    slug,
    project,
    stepSlug,
    args,
    mode,
    context,
    database,
    live.resolution,
    cursor,
    live,
    commitCount,
    listNotes,
    resolveChange,
  )
}
