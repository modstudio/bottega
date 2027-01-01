// concern: workflow cursor serving
/** Resolves one served step and applies its hosted-first cursor transition. */

import type { Database } from 'bun:sqlite'
import { nowIso, writableDb } from '../database/db.ts'
import { machineId } from '../record/machine-identity.ts'
import { taskFlowRequestId } from '../record/record-task-flow-write-contract.ts'
import { taskFlowWriteTarget } from '../record/record-task-flow-write-target.ts'
import type { AutonomyResolution, LiveCursorAutonomy } from './autonomy.ts'
import { isFlowCursor, refuseUnsupportedFlow } from './flow-cursor-row.ts'
import { saveTaskFlow } from './task-flow-save.ts'
import type { TaskFlowIntentInput } from './task-flow-store-types.ts'
import { type CommitCountPort, readCommitsPastLanding } from './workflow-compose-branch.ts'
import { selectWorkflowCursorForKeyAdoption } from './workflow-cursor-adoption.ts'
import { resolveCursorArguments, workflowKeyOf } from './workflow-cursor-arguments.ts'
import { cursorAutonomy } from './workflow-cursor-autonomy.ts'
import {
  type ExpandedCursorArguments,
  expandedCursorArguments,
} from './workflow-cursor-change-arguments.ts'
import { insertWorkflowCursor, type ListWorkflowNotesPort } from './workflow-cursor-compose.ts'
import {
  boundChangeTreeLine,
  foreignCursorOwnerNotice,
  formatCursorOpened,
  formatCursorResumed,
} from './workflow-cursor-format.ts'
import { closeFlowQuestion, closeQuestionBeforeAdvance } from './workflow-cursor-mutation.ts'
import { refuseInvalidServe } from './workflow-cursor-result.ts'
import {
  findWorkflowCursor,
  readThroughWorkflowCursorContext,
  type SelectableCursorRow,
  selectUntouchedKeylessWorkflowCursor,
  type WorkflowCursorContext,
} from './workflow-cursor-selection.ts'
import {
  type CursorTrailEntry,
  effectiveClosedSteps,
  isClosedStep,
} from './workflow-cursor-trail.ts'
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
  rowChange,
  suppliedCursorTreeArguments,
  type WorkflowChangeTreeResolver,
  workflowCursorBoundChange,
} from './workflow-cursor-worktrees.ts'
import { renewOwnedFlow } from './workflow-lease-renewal.ts'
import { releasedArguments } from './workflow-owed-arguments.ts'
import { refuseMissingWorkflowStepArguments } from './workflow-step-arguments.ts'
import { offStepRefusal, storedStepPlan } from './workflow-step-plan.ts'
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
    stepPlan: storedStepPlan(row.step_plan),
  }
  const stored = JSON.parse(row.args) as Record<string, string>
  const autonomy = cursorAutonomy(row, live)
  const expanded = await expandedCursorArguments({
    stored,
    workflow: row.workflow_slug,
    project: row.project,
    mode: row.mode_slug,
    database,
    selection,
    autonomy,
    resolveChange,
    rowChange: rowChange(row),
  })
  return composeWorkflow(
    row.workflow_slug,
    row.project,
    row.mode_slug,
    expanded.args,
    database,
    selection,
    autonomy,
    expanded,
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
    return { args: input.effectiveArgs, boundChange: null, treeState: 'resolved' }
  return expandedCursorArguments({
    stored: input.effectiveArgs,
    workflow: slug,
    project,
    mode,
    database,
    selection: input.selection,
    autonomy: cursorAutonomy(row, live),
    resolveChange,
    rowChange: rowChange(row),
  })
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
  if (handled) refuseUnsupportedFlow(handled, 'serve', { args })
  const preliminary =
    handled && decideCursorStart(handled.state) === 'reuse'
      ? await cursorComposition(handled, database, live, resolveChange)
      : composeWorkflow(slug, project, mode, args, database, { mode, previewOnly: true }, autonomy)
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
    row && startDecision === 'reuse'
      ? resolveCursorArguments(
          row,
          await suppliedCursorTreeArguments(row, args, database, resolveChange),
          database,
        )
      : null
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
    expanded,
  )
  const resolvedStepSlug = resolveWorkflowStepReference(stepSlug, [
    { mode, steps: composition.steps.map((step) => step.slug) },
  ])
  const index = composition.steps.findIndex((step) => step.slug === resolvedStepSlug)
  if (index < 0) {
    if (composition.offSteps?.some(({ slug: offSlug }) => offSlug === resolvedStepSlug))
      throw new Error(offStepRefusal(project, resolvedStepSlug))
    throw new Error(`workflow "${slug}" has no step "${resolvedStepSlug}"`)
  }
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
    refuseMissingWorkflowStepArguments(
      prepared.composition.needs.arguments ?? [],
      boundChangeTreeLine(prepared.expanded, prepared.expanded.args.key),
    )
    const opened = await insertWorkflowCursor(
      prepared.composition,
      context,
      database,
      autonomy,
      commitCount,
      false,
      undefined,
      listNotes,
      resolveChange,
    )
    const bound = workflowCursorBoundChange(opened.args) !== null
    prepared = await prepareStepServe(
      slug,
      project,
      stepSlug,
      bound ? {} : args,
      mode,
      context,
      database,
      autonomy,
      bound ? opened.id : cursor,
      live,
      resolveChange,
    )
  }
  return prepared
}

const openWorkflowCursor = (
  composition: ReturnType<typeof composeWorkflow>,
  context: WorkflowCursorContext,
  database: Database,
  autonomy: AutonomyResolution | undefined,
  commitCount: CommitCountPort,
  listNotes?: ListWorkflowNotesPort,
  resolveChange?: WorkflowChangeTreeResolver,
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
    resolveChange,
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
): Promise<string | undefined> {
  const argumentsChanged =
    resolvedArguments !== null &&
    (resolvedArguments.encoded !== row.args || resolvedArguments.closed !== row.closed)
  // Only its holder resumes a waiting flow; for another session a fetch reads the step.
  const resume =
    decision.resume &&
    (!isFlowCursor(row) || (row.state === 'awaiting-ruling' && row.session_id === context.session))
  const move = decision.move || resume
  const readOnly = !move && !argumentsChanged
  refuseUnsupportedFlow(row, 'serve', {
    args: resolvedArguments?.args,
  })
  if (readOnly) return
  if (isFlowCursor(row) && move && decision.slug !== row.step_slug)
    throw new Error('flow cursor does not support stage-update changing step')
  const at = nowIso()
  const payload: TaskFlowIntentInput<'stage-update'> = {
    requestId: taskFlowRequestId('stage-update', [row.record_id, String(row.revision)]),
    stages: [
      {
        id: row.record_id,
        expectedRevision: row.revision,
        values: {
          ...(move
            ? {
                activeOrdinal: decision.ordinal,
                activeSlug: decision.slug,
                state: 'running' as const,
                question: null,
                sessionId: isFlowCursor(row)
                  ? cursorOwnerAfter('serve', null, context.session)
                  : cursorOwnerAfter('serve', row.session_id, context.session),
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
  let notice: string | undefined
  const writeRow = isFlowCursor(row)
    ? await renewOwnedFlow(row, context.session, database, context.taskFlowClient, (line) => {
        notice = line
      })
    : row
  if (move) await closeFlowQuestion(writeRow, 'advanced-without-ruling', at, database)
  await saveTaskFlow('stage-update', payload, {
    target: taskFlowWriteTarget(writeRow, database),
    client: context.taskFlowClient,
    between: async () => {
      if (move) await closeQuestionBeforeAdvance(row, at, database)
    },
    after: (_store, result) => {
      const revision = result.revisions[row.record_id]!
      row.revision = revision
      row.session_id = writeRow.session_id
      if (resolvedArguments) {
        row.args = resolvedArguments.encoded
        row.closed = resolvedArguments.closed
      }
      if (move) {
        row.ordinal = decision.ordinal
        row.step_slug = decision.slug
        row.state = 'running'
      }
    },
  })
  return notice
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
      releasedArguments(JSON.parse(row.closed) as CursorTrailEntry[]),
    ),
    row.record_id,
    database,
    context.taskFlowClient,
    isFlowCursor(row) ? row : undefined,
  )
}

async function servePreparedStep(
  prepared: Awaited<ReturnType<typeof refreshStepServe>>,
  row: CursorRow,
  decision: Extract<ReturnType<typeof decideCursorTransition>, { action: 'serve' }>,
  live: LiveCursorAutonomy | undefined,
  context: WorkflowCursorContext,
  database: Database,
) {
  const render = (current: CursorRow) =>
    servedWorkflowStep(prepared, current, decision, live, context, database)
  const flowStep = isFlowCursor(row)
    ? await render({ ...row, closed: prepared.resolvedArguments?.closed ?? row.closed })
    : null
  const takeoverNotice = await applyServeTransition(
    row,
    decision,
    context,
    database,
    prepared.resolvedArguments,
  )
  const served = flowStep ?? (await render(row))
  return { served, takeoverNotice }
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
  const decision = serveDecision(prepared, slug, mode, args)
  const { row, effective } = await openPreparedStep(
    prepared,
    context,
    database,
    autonomy,
    commitCount,
    listNotes,
    live,
    resolveChange,
  )
  return finishStepServe(
    effective,
    row,
    decision,
    live,
    context,
    database,
    cursor,
    prepared.opensCursor,
  )
}

async function openPreparedStep(
  prepared: Awaited<ReturnType<typeof refreshStepServe>>,
  context: WorkflowCursorContext,
  database: Database,
  autonomy: AutonomyResolution | undefined,
  commitCount: CommitCountPort,
  listNotes: ListWorkflowNotesPort | undefined,
  live: LiveCursorAutonomy | undefined,
  resolveChange: WorkflowChangeTreeResolver | undefined,
) {
  if (prepared.row) return { row: prepared.row, effective: prepared }
  const { composition, expanded, requested } = prepared
  refuseMissingWorkflowStepArguments(
    composition.needs.arguments ?? [],
    boundChangeTreeLine(expanded, expanded.args.key),
  )
  const row = await openWorkflowCursor(
    composition,
    context,
    database,
    autonomy,
    commitCount,
    listNotes,
    resolveChange,
  )
  if (!workflowCursorBoundChange(row.args)) return { row, effective: prepared }
  const effective = await prepareStepServe(
    composition.workflow.slug,
    composition.project,
    requested.slug,
    {},
    composition.mode!.slug,
    context,
    database,
    autonomy,
    row.id,
    live,
    resolveChange,
  )
  return { row, effective }
}

async function finishStepServe(
  prepared: Awaited<ReturnType<typeof refreshStepServe>>,
  row: CursorRow,
  decision: Extract<ReturnType<typeof decideCursorTransition>, { action: 'serve' }>,
  live: LiveCursorAutonomy | undefined,
  context: WorkflowCursorContext,
  database: Database,
  cursor: number | undefined,
  opensCursor: boolean,
) {
  const { composition, requested, index, expanded } = prepared
  const { served, takeoverNotice } = await servePreparedStep(
    prepared,
    row,
    decision,
    live,
    context,
    database,
  )
  const flow = JSON.parse(row.closed) as CursorTrailEntry[]
  return {
    ...served,
    next: workflowCursorStepSuccessor(
      composition.steps,
      effectiveClosedSteps(flow),
      decision.ordinal,
    ),
    cursor: row.id,
    flow: flow.filter(isClosedStep),
    ...(flow.some((entry) => 'event' in entry && entry.event === 'returned')
      ? { trail: flow }
      : {}),
    pass: stepPass(flow.filter(isClosedStep), composition.steps, decision.ordinal),
    notice: [
      takeoverNotice,
      expanded.treeNotice,
      serveNotices({
        row,
        session: context.session,
        opensCursor,
        suppliedCursor: cursor,
        slug: composition.workflow.slug,
        mode: composition.mode!.slug,
        requested,
        requestedIndex: index,
        decision,
      }),
    ]
      .filter(Boolean)
      .join('\n'),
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
