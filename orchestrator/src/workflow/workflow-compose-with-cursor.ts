// concern: compose and serve the selected workflow representation

import type { Database } from 'bun:sqlite'
import { db } from '../database/db.ts'
import type { LiveCursorAutonomy } from './autonomy.ts'
import { isFlowCursor } from './flow-cursor-row.ts'
import { refuseLegacyFlowDefinition } from './flow-kind-steps.ts'
import { refuseFreshLegacyCompose } from './work-phase.ts'
import { type CommitCountPort, readCommitsPastLanding } from './workflow-compose-branch.ts'
import { followComposeTaskClaim } from './workflow-compose-claim.ts'
import {
  composeNumberedFlow,
  composeTaskHasNumberedFlow,
  projectTrialsFlows,
} from './workflow-compose-flow.ts'
import { reuseWorkflowCursor } from './workflow-compose-reuse.ts'
import { selectWorkflowCursorForKeyAdoption } from './workflow-cursor-adoption.ts'
import { workflowKeyOf as keyOf } from './workflow-cursor-arguments.ts'
import {
  assertPlanTaskNoteProvenance,
  closeGraduatingExploreForReuse,
  insertWorkflowCursor,
  type ListWorkflowNotesPort,
  refuseLocalComposeBranch,
} from './workflow-cursor-compose.ts'
import {
  findWorkflowCursor,
  readThroughWorkflowCursorContext,
  type SelectableCursorRow,
  type WorkflowCursorContext,
} from './workflow-cursor-selection.ts'
import { cursorComposition } from './workflow-cursor-serve.ts'
import { decideCursorStart } from './workflow-cursor-transition.ts'
import {
  suppliedCursorTreeArguments,
  type WorkflowChangeTreeResolver,
} from './workflow-cursor-worktrees.ts'
import type { FinishExploreLifecycle } from './workflow-explore-lifecycle-close.ts'
import { handoffGraduatingExplore } from './workflow-handoff.ts'
import type { CursorSummary } from './workflow-handoff-types.ts'
import { recordedSelection } from './workflow-step-plan.ts'
import { followTaskCursorClaim, type TaskCursorClaimPorts } from './workflow-task-claim.ts'
import { linkResolvedWorkflowTask } from './workflow-task-linking.ts'
import { composeWorkflow } from './workflows.ts'

const takenOverFrom = (
  row: SelectableCursorRow | null,
  context: WorkflowCursorContext,
): string | null =>
  row?.session_id && context.session && row.session_id !== context.session ? row.session_id : null

const canonicalFlowArgs = (args: Record<string, string>, key: string | undefined) =>
  key && keyOf(args) ? { ...args, key } : args

const reusesLegacy = (row: SelectableCursorRow | null) =>
  !isFlowCursor(row) && decideCursorStart(row?.state ?? null) === 'reuse'

async function selectComposeCursor(
  shape: ReturnType<typeof composeWorkflow>,
  context: WorkflowCursorContext,
  database: Database,
  trial: boolean,
  flowKey: string,
  cursor?: number,
) {
  const project = shape.project
  const workflow = shape.workflow.slug
  const mode = shape.mode!.slug
  const args = shape.arguments
  const selected = await selectWorkflowCursorForKeyAdoption({
    project,
    workflow,
    mode,
    args,
    cursor,
    context,
    database,
    taskHasNumberedFlow: trial
      ? () => composeTaskHasNumberedFlow(project, flowKey, context, database)
      : undefined,
  })
  const row =
    selected.row ??
    (trial && !keyOf(args)
      ? await findWorkflowCursor(project, workflow, mode, args, context, database, cursor)
      : null)
  return { row, adopted: selected.adopted }
}

export function composeWorkflowPreview(
  slug: string,
  project: string,
  mode: string | undefined,
  args: Record<string, string>,
  context: WorkflowCursorContext,
  selection: { version?: number; catalogueVersion?: number },
  live: LiveCursorAutonomy,
  database = db(),
) {
  refuseFreshLegacyCompose(
    projectTrialsFlows(project, database),
    slug,
    project,
    context.taskHasChildren,
  )
  return composeWorkflow(slug, project, mode, args, database, selection, live.resolution)
}

export const workflowComposeWithCursor =
  (finish: FinishExploreLifecycle) =>
  async (
    slug: string,
    project: string,
    mode: string | undefined,
    args: Record<string, string>,
    context: WorkflowCursorContext,
    d: Database = db(),
    selection: { version?: number; catalogueVersion?: number } = {},
    live: LiveCursorAutonomy,
    commitCount: CommitCountPort = readCommitsPastLanding,
    taskClaimPorts?: TaskCursorClaimPorts,
    cursorHandle?: number,
    listNotes?: ListWorkflowNotesPort,
    resolveChange?: WorkflowChangeTreeResolver,
  ) => {
    const trial = projectTrialsFlows(project, d)
    // The lifecycle store compares keys exactly, so a flow takes the tracker's spelling.
    const flowArgs = canonicalFlowArgs(args, context.taskKey)
    const composeFresh = (values: Record<string, string>) =>
      composeWorkflow(slug, project, mode, values, d, selection, live.resolution)
    const shape = composeWorkflow(slug, project, mode, args, d, { ...selection, previewOnly: true })
    if (!trial) refuseLegacyFlowDefinition(shape, trial)
    if (!shape.mode || shape.needs.arguments) {
      refuseFreshLegacyCompose(trial, slug, project, context.taskHasChildren)
      return { ...shape, cursor: null, graduated: undefined }
    }
    await refuseLocalComposeBranch(
      {
        project: shape.project,
        workflow: shape.workflow,
        mode: shape.mode,
        arguments: shape.arguments,
      },
      context,
      d,
      commitCount,
    )
    await readThroughWorkflowCursorContext(project, context, d)
    const earlyLink = trial ? null : await linkResolvedWorkflowTask(project, context, d)
    const { row: existing, adopted } = await selectComposeCursor(
      shape,
      context,
      d,
      trial,
      keyOf(flowArgs),
      cursorHandle,
    )
    const start = decideCursorStart(existing?.state ?? null)
    if (!reusesLegacy(existing))
      refuseFreshLegacyCompose(trial, slug, project, context.taskHasChildren)
    const taskLinkNotice = trial ? await linkResolvedWorkflowTask(project, context, d) : earlyLink
    if (shape.flowOnly && !reusesLegacy(existing)) {
      return composeTrialResult(composeFresh(flowArgs), context, d, {
        args: flowArgs,
        live,
        resolveChange,
        listNotes,
        taskClaimPorts,
        taskLinkNotice,
      })
    }
    const composition =
      start === 'reuse'
        ? composeWorkflow(slug, project, mode, args, d, recordedSelection(selection, existing!))
        : composeFresh(args)
    return composeLegacyResult(composition, context, d, {
      existing,
      start,
      adopted,
      args,
      finish,
      live,
      commitCount,
      taskClaimPorts,
      listNotes,
      resolveChange,
      taskLinkNotice,
    })
  }

async function composeTrialResult(
  composition: ReturnType<typeof composeWorkflow>,
  context: WorkflowCursorContext,
  d: Database,
  options: {
    args: Record<string, string>
    live: LiveCursorAutonomy
    resolveChange?: WorkflowChangeTreeResolver
    listNotes?: ListWorkflowNotesPort
    taskClaimPorts?: TaskCursorClaimPorts
    taskLinkNotice: string | null
  },
) {
  const { args, listNotes, taskClaimPorts, live, resolveChange, taskLinkNotice } = options
  const { row, opened, explore } = await composeNumberedFlow(composition, args, context, d, () =>
    assertPlanTaskNoteProvenance(composition, listNotes),
  )
  const claimWarning = await followComposeTaskClaim(row, 'warn', context, d, taskClaimPorts)
  return {
    ...(await cursorComposition(row, d, live, resolveChange)),
    cursor: {
      id: row.id,
      n: row.ordinal + 1,
      slug: row.step_slug,
      state: row.state,
      opened,
      previousSession: null,
    },
    ...(explore ? { exploreFlow: explore } : {}),
    ...(claimWarning ? { claimWarning } : {}),
    taskLinkNotice,
    graduated: undefined,
  }
}

const claimRefusal = (start: ReturnType<typeof decideCursorStart>) =>
  start === 'reuse' ? 'warn' : 'abandon'

async function composeLegacyResult(
  composition: ReturnType<typeof composeWorkflow>,
  context: WorkflowCursorContext,
  d: Database,
  options: {
    existing: SelectableCursorRow | null
    start: ReturnType<typeof decideCursorStart>
    adopted: boolean
    args: Record<string, string>
    finish: FinishExploreLifecycle
    live: LiveCursorAutonomy
    commitCount: CommitCountPort
    taskClaimPorts?: TaskCursorClaimPorts
    listNotes?: ListWorkflowNotesPort
    resolveChange?: WorkflowChangeTreeResolver
    taskLinkNotice: string | null
  },
) {
  const {
    existing,
    start,
    adopted,
    args,
    finish,
    live,
    commitCount,
    taskClaimPorts,
    listNotes,
    resolveChange,
    taskLinkNotice,
  } = options
  const handedOff =
    start === 'reuse'
      ? undefined
      : await handoffGraduatingExplore(composition, context, d, {
          live,
          commitCount,
          taskClaimPorts,
          listNotes,
        })
  let row!: SelectableCursorRow
  if (handedOff) row = handedOff.row
  else if (existing && start === 'reuse')
    row = await reuseWorkflowCursor(
      existing,
      await suppliedCursorTreeArguments(existing, args, d, resolveChange),
      context,
      d,
    )
  else
    row = await insertWorkflowCursor(
      composition,
      context,
      d,
      live.resolution,
      commitCount,
      false,
      undefined,
      listNotes,
      resolveChange,
    )
  if (adopted)
    await followTaskCursorClaim(
      {
        project: row.project,
        taskKey: row.workflow_key,
        session: context.session,
        verb: 'compose',
        database: d,
      },
      taskClaimPorts,
    )
  const onRefusal = claimRefusal(start)
  const claimWarning = handedOff
    ? handedOff.claimWarning
    : adopted
      ? null
      : await followComposeTaskClaim(row, onRefusal, context, d, taskClaimPorts)
  const cursor = {
    id: row.id,
    n: row.ordinal + 1,
    slug: row.step_slug,
    state: row.state,
    opened: Boolean(handedOff) || start !== 'reuse',
    previousSession: !handedOff && start === 'reuse' ? takenOverFrom(existing, context) : null,
  } satisfies CursorSummary
  const graduated =
    handedOff?.graduated ??
    (start === 'reuse'
      ? await closeGraduatingExploreForReuse(composition, context, d, finish, cursor.id)
      : undefined)
  return {
    ...(await cursorComposition(row, d, live, resolveChange)),
    cursor,
    ...(claimWarning ? { claimWarning } : {}),
    taskLinkNotice,
    graduated,
  }
}
