import type { Database } from 'bun:sqlite'
import { newRecordId } from '../../../shared/record-id.ts'
import { nowIso, writableDb } from '../database/db.ts'
import { notifyWaitingItem } from '../operator/operator-waiting.ts'
import { machineId } from '../record/machine-identity.ts'
import { taskFlowRequestId } from '../record/record-task-flow-write-contract.ts'
import { taskFlowWriteTarget } from '../record/record-task-flow-write-target.ts'
import type { LiveCursorAutonomy } from './autonomy.ts'
import { type FlowCursorRow, isFlowCursor, refuseUnsupportedFlow } from './flow-cursor-row.ts'
import type { CatalogueStep } from './step-catalogue-definition.ts'
import { decideWorkflowTakeover, workflowTakeoverNotice } from './task-flow-decision.ts'
import { saveTaskFlow } from './task-flow-save.ts'
import { taskFlowReadStore } from './task-flow-store.ts'
import type { TaskFlowIntentInput } from './task-flow-store-types.ts'
import { closeFinishedCursorChange } from './workflow-change-close.ts'
import { workflowComposeWithCursor } from './workflow-compose-with-cursor.ts'
import { adoptWorkflowTask } from './workflow-cursor-adoption.ts'
import { resolveCursorArguments } from './workflow-cursor-arguments.ts'
import { cursorName } from './workflow-cursor-format.ts'
import {
  abandonWorkflowCursor,
  closeFlowQuestion,
  closeQuestionBeforeAdvance,
  releaseClosedCursor,
} from './workflow-cursor-mutation.ts'
import {
  refuseMissingAbandonReason,
  refuseMissingCloseNote,
  refuseTerminalCursor,
} from './workflow-cursor-result.ts'
import { awaitWorkflowRulingImpl } from './workflow-cursor-ruling.ts'
import {
  adoptLinkedTask,
  type SelectableCursorRow,
  selectByHandle,
  type WorkflowCursorContext,
} from './workflow-cursor-selection.ts'
import { cursorComposition } from './workflow-cursor-serve.ts'
import {
  type ClosedStep,
  type CursorTrailEntry,
  effectiveClosedSteps,
  isClosedStep,
  skippedClosedStep,
} from './workflow-cursor-trail.ts'
import {
  cursorOwnerAfter,
  decideConditionalAdvance,
  decideStepOutcome,
} from './workflow-cursor-transition.ts'
import {
  suppliedCursorTreeArguments,
  type WorkflowChangeTreeResolver,
} from './workflow-cursor-worktrees.ts'
import type { WorkflowEvidenceInput } from './workflow-evidence-input.ts'
import { refuseFinishWithLiveWriter } from './workflow-finish-live-writer-adapter.ts'
import {
  DEFAULT_EXPECTED_EXIT_CODE,
  DEFAULT_EXPECTED_STATUS,
  type Floor,
  type FloorDecision,
} from './workflow-floor.ts'
import { refuseForeignKeylessCursor } from './workflow-floor-apply.ts'
import { type FloorEvidencePorts, productionFloorPorts } from './workflow-floor-evidence.ts'
import { withReplayedFloorEvidenceAsync } from './workflow-floor-evidence-replay.ts'
import { cursorClosingStep, cursorStepOutcomes } from './workflow-flow-close.ts'
import type { CursorSummary } from './workflow-handoff-types.ts'
import { refuseKeylessStepClose } from './workflow-keyless-close.ts'
import { refuseHeldFlow, renewOwnedFlow } from './workflow-lease-renewal.ts'
import type { WorkflowLifecycleAttemptPorts } from './workflow-lifecycle-attempt.ts'
import {
  prepareWorkflowSelfRuling,
  type recordWorkflowSelfRuling,
  type WorkflowSelfRulingInput,
} from './workflow-self-ruling-mutation.ts'
import { renderStageAdvanceResult } from './workflow-stage-advance-result.ts'
import { closeBoundStage, writeBoundStageAttempt } from './workflow-stage-exit-close.ts'
import type { StageExitPorts } from './workflow-stage-exit-ports.ts'
import { followAdvanceClaimWithWarning } from './workflow-task-claim.ts'
import { linkResolvedWorkflowTask, withLinkedWorkflowTask } from './workflow-task-linking.ts'
import { advanceTextDeletionIds, unresolvedWorkflowTextReportForStage } from './workflow-text.ts'
import { closeUnboundStep } from './workflow-unbound-step-close.ts'
import type { composeWorkflow } from './workflows.ts'

type CursorRow = SelectableCursorRow

/** Re-reads, inside the close transaction, a cursor the close service selected. */
async function reselectCursor(
  selected: SelectableCursorRow,
  args: Record<string, string>,
  context: WorkflowCursorContext,
  d: Database,
): Promise<CursorRow> {
  const row = (await selectByHandle(
    selected.id,
    {
      project: selected.project,
      workflow: selected.workflow_slug,
      mode: selected.mode_slug,
      key: selected.workflow_key || undefined,
    },
    d,
    true,
    context.taskFlowClient,
    context,
  )) as CursorRow
  const moved =
    row.updated_at !== selected.updated_at ||
    row.state !== selected.state ||
    row.ordinal !== selected.ordinal ||
    row.step_slug !== selected.step_slug
  if (moved) {
    refuseTerminalCursor(row)
    throw new Error(
      `${cursorName(row.workflow_slug, row.mode_slug, row.workflow_key, true)} changed while it was being closed; run the close again`,
    )
  }
  adoptLinkedTask(row, args, context)
  return row
}

export const composeWorkflowWithCursor = workflowComposeWithCursor(writeFinishingWorkflowAdvance)

function persistFloorClose(
  row: CursorRow,
  decision: Extract<FloorDecision, { action: 'allow' }>,
  floors: Floor[],
  at: string,
): Pick<ClosedStep, 'evidence' | 'deferred' | 'satisfied'> & {
  obligationInsert?: Record<string, unknown>
  obligationUpdate?: Record<string, unknown>
} {
  let deferred: ClosedStep['deferred']
  let obligationInsert: Record<string, unknown> | undefined
  if (decision.defer) {
    const floor = floors.find((item) => item.kind === decision.defer?.floor)
    const id = newRecordId()
    deferred = { id, floor: decision.defer.floor, reason: decision.defer.reason }
    obligationInsert = {
      id,
      stageRecordId: row.record_id,
      stepOrdinal: row.ordinal + 1,
      stepSlug: row.step_slug,
      floor: decision.defer.floor,
      requirePullRequest: Boolean(floor?.requirePullRequest),
      expectedExitCode: floor?.expectedExitCode ?? DEFAULT_EXPECTED_EXIT_CODE,
      expectedStatus: floor?.expectedStatus ?? DEFAULT_EXPECTED_STATUS,
      floorDeferrable: Boolean(floor?.deferrable),
      reason: decision.defer.reason,
      sessionId: row.session_id,
      createdAt: at,
      satisfiedAt: null,
      satisfiedStepOrdinal: null,
      satisfiedStepSlug: null,
      satisfiedEvidence: null,
      abandonedAt: null,
      abandonedReason: null,
      operatorRuling: Boolean(floor?.operatorRuling),
    }
  }
  return {
    ...(decision.refs.length ? { evidence: decision.refs } : {}),
    ...(deferred ? { deferred } : {}),
    ...(decision.satisfyId ? { satisfied: decision.satisfyId } : {}),
    ...(obligationInsert ? { obligationInsert } : {}),
    ...(decision.satisfyId
      ? {
          obligationUpdate: {
            id: decision.satisfyId,
            stageRecordId: row.record_id,
            satisfiedAt: at,
            satisfiedStepOrdinal: row.ordinal + 1,
            satisfiedStepSlug: row.step_slug,
            satisfiedEvidence: decision.refs,
          },
        }
      : {}),
  }
}

function appendWorkflowClose(
  row: CursorRow,
  composition: ReturnType<typeof composeWorkflow>,
  closed: CursorTrailEntry[],
  note: string,
  outcome: string | undefined,
  floor: Extract<FloorDecision, { action: 'allow' }>,
  floors: Floor[],
  skipped: ReturnType<typeof decideConditionalAdvance>['skipped'],
  reentered: ReturnType<typeof decideConditionalAdvance>['reentered'],
  at: string,
): { obligationInsert?: Record<string, unknown>; obligationUpdate?: Record<string, unknown> } {
  const review = composition.steps[row.ordinal]?.resolvedAutonomy.value === 'review'
  const floorPersistence = persistFloorClose(row, floor, floors, at)
  const { obligationInsert, obligationUpdate, ...trailFields } = floorPersistence
  closed.push({
    n: row.ordinal + 1,
    slug: row.step_slug,
    note,
    at,
    ...(outcome ? { outcome } : {}),
    ...(reentered ? { reentered } : {}),
    ...(review ? { review: true as const } : {}),
    ...trailFields,
  })
  for (const { step, ordinal, reason } of skipped)
    closed.push(skippedClosedStep(step.slug, ordinal, at, reason))
  return { obligationInsert, obligationUpdate }
}

async function closeFloorsForStep(
  row: CursorRow,
  composition: ReturnType<typeof composeWorkflow>,
  evidence: WorkflowEvidenceInput,
  ports: FloorEvidencePorts,
  selfRuling: WorkflowSelfRulingInput | undefined,
  outcome: string | undefined,
  d: Database,
  client?: WorkflowCursorContext['taskFlowClient'],
  callerSession?: string | null,
  stageExitPorts?: StageExitPorts,
) {
  const closed = JSON.parse(row.closed) as CursorTrailEntry[]
  const numbered = isFlowCursor(row)
  const currentStep = cursorClosingStep(
    composition.steps[row.ordinal]!,
    numbered,
    closed.filter(isClosedStep),
    outcome,
    composition.facts,
  )
  const outcomeDecision = decideStepOutcome(
    currentStep.slug,
    cursorStepOutcomes(currentStep, numbered, closed.filter(isClosedStep)),
    outcome,
  )
  if (outcomeDecision.action === 'refuse') throw new Error(outcomeDecision.message)
  const advance = decideConditionalAdvance(
    composition.steps,
    effectiveClosedSteps(closed),
    row.ordinal,
    outcome,
    closed.filter(isClosedStep),
  )
  const bound = await closeBoundStage({
    row,
    currentStep,
    nextStep: advance.ordinal === null ? null : composition.steps[advance.ordinal]!,
    requireRuling: advance.requireRuling,
    evidence,
    selfRuling,
    outcome,
    session: callerSession,
    arguments: composition.arguments,
    database: d,
    ports: stageExitPorts,
  })
  if (bound) {
    return {
      closed,
      advance,
      floors: [],
      floor: { action: 'allow' as const, enforcement: 'floors' as const, refs: [] },
      outputs: bound.outputs,
      selfRulingPlan: undefined,
      selfRulingQuestionNumber: bound.selfRulingQuestionNumber,
    }
  }
  const unbound = await closeUnboundStep({
    row,
    arguments: composition.arguments,
    currentStep,
    evidence,
    ports,
    selfRuling,
    outcome,
    finishing: advance.ordinal === null,
    requireRuling: advance.requireRuling,
    database: d,
    client,
    session: callerSession,
  })
  return {
    closed,
    advance,
    ...unbound,
    outputs: [],
  }
}

async function persistWorkflowAdvance(
  row: CursorRow,
  composition: ReturnType<typeof composeWorkflow>,
  closesText: boolean,
  closed: CursorTrailEntry[],
  note: string,
  outcome: string | undefined,
  floor: Extract<FloorDecision, { action: 'allow' }>,
  floors: Floor[],
  advance: ReturnType<typeof decideConditionalAdvance>,
  context: WorkflowCursorContext,
  d: Database,
  takeoverFromMachineId: string | null,
  selfRulingPlan?: Parameters<typeof recordWorkflowSelfRuling>[0],
  writeRow?: CursorRow,
): Promise<string | null> {
  const at = nowIso()
  const obligationPlan = appendWorkflowClose(
    row,
    composition,
    closed,
    note,
    outcome,
    floor,
    floors,
    advance.skipped,
    advance.reentered,
    at,
  )
  const finishing = advance.ordinal === null
  const next = finishing ? null : composition.steps[advance.ordinal as number]!
  const deleteTextIds = await advanceTextDeletionIds(row, closesText, d, context.taskFlowClient)
  if (finishing) {
    return await writeFinishingWorkflowAdvance({
      row,
      writeRow,
      closed,
      deleteTextIds,
      obligationPlan,
      callerSession: context.session,
      takeoverFromMachineId,
      database: d,
      taskFlowClient: context.taskFlowClient,
      selfRulingPlan,
      at,
    })
  }
  const { parts, obligationInserts, obligationUpdates } = advanceRecordRows(
    row,
    null,
    obligationPlan,
  )
  const payload: TaskFlowIntentInput<'advance'> = {
    requestId: taskFlowRequestId('advance', parts),
    stage: {
      id: row.record_id,
      expectedRevision: row.revision,
      values: {
        arguments: JSON.parse(row.args) as Record<string, string>,
        activeOrdinal: advance.ordinal!,
        activeSlug: next!.slug,
        state: 'running',
        closedStepNotes: closed,
        question: null,
        sessionId: cursorOwnerAfter(
          'advance',
          writeRow?.session_id ?? row.session_id,
          context.session,
        ),
        takenOverFromMachineId: takeoverFromMachineId,
        lastAdvancedMachineId: machineId(),
        updatedAt: at,
      },
    },
    obligationInserts,
    obligationUpdates,
    deleteTextIds,
  }
  await prepareWorkflowSelfRuling(selfRulingPlan, payload, d, Boolean(writeRow))
  await closeFlowQuestion(row, 'advanced-without-ruling', at, d)
  await saveTaskFlow('advance', payload, {
    target: taskFlowWriteTarget(writeRow ?? row, d),
    client: context.taskFlowClient,
    between: () => closeQuestionBeforeAdvance(row, at, d),
  })
  return null
}

export async function writeFinishingWorkflowAdvance(input: {
  row: SelectableCursorRow
  writeRow?: SelectableCursorRow
  closed: CursorTrailEntry[]
  deleteTextIds: string[]
  obligationPlan?: ReturnType<typeof appendWorkflowClose>
  callerSession: string | null | undefined
  takeoverFromMachineId?: string | null
  database: Database
  taskFlowClient?: WorkflowCursorContext['taskFlowClient']
  selfRulingPlan?: Parameters<typeof recordWorkflowSelfRuling>[0]
  at?: string
}): Promise<string | null> {
  const { row, database, closed, deleteTextIds } = input
  const at = input.at ?? nowIso()
  const flow = await selectClosingTaskFlow(row, database, input.taskFlowClient)
  const closingFlow = flow?.open_stage_cursor_record_id === row.record_id ? flow : null
  const { parts, obligationInserts, obligationUpdates } = advanceRecordRows(
    row,
    closingFlow,
    input.obligationPlan ?? {},
  )
  const payload: TaskFlowIntentInput<'advance'> = {
    requestId: taskFlowRequestId('advance', parts),
    stage: {
      id: row.record_id,
      expectedRevision: row.revision,
      values: {
        arguments: JSON.parse(row.args) as Record<string, string>,
        activeOrdinal: row.ordinal,
        activeSlug: row.step_slug,
        state: 'done',
        closedStepNotes: closed,
        question: null,
        sessionId: cursorOwnerAfter(
          'advance',
          input.writeRow?.session_id ?? row.session_id,
          input.callerSession,
        ),
        takenOverFromMachineId: input.takeoverFromMachineId,
        lastAdvancedMachineId: machineId(),
        updatedAt: at,
      },
    },
    ...(closingFlow
      ? {
          flow: {
            id: closingFlow.record_id,
            expectedRevision: closingFlow.revision,
            values: {
              openStageRecordId: null,
              updatedMachineId: machineId(),
              updatedAt: at,
            },
          },
        }
      : {}),
    obligationInserts,
    obligationUpdates,
    deleteTextIds,
  }
  await prepareWorkflowSelfRuling(input.selfRulingPlan, payload, database, isFlowCursor(row))
  await closeFlowQuestion(row, 'advanced-without-ruling', at, database)
  await saveTaskFlow('advance', payload, {
    target: taskFlowWriteTarget(input.writeRow ?? row, database),
    client: input.taskFlowClient,
    between: () => closeQuestionBeforeAdvance(row, at, database),
  })
  return releaseClosedCursor(row, input.callerSession, 'finish', database)
}

async function selectClosingTaskFlow(
  row: CursorRow,
  database: Database,
  client?: WorkflowCursorContext['taskFlowClient'],
) {
  if (!row.task_flow_record_id) return null
  return await taskFlowReadStore(database, client).flowState(row.task_flow_record_id)
}

function advanceRecordRows(
  row: CursorRow,
  flow: { record_id: string; revision: number } | null,
  obligationPlan: ReturnType<typeof appendWorkflowClose>,
): {
  parts: string[]
  obligationInserts: NonNullable<TaskFlowIntentInput<'advance'>['obligationInserts']>
  obligationUpdates: NonNullable<TaskFlowIntentInput<'advance'>['obligationUpdates']>
} {
  const rows = [
    { id: row.record_id, revision: row.revision },
    ...(flow ? [{ id: flow.record_id, revision: flow.revision }] : []),
  ]
  const obligationInserts = obligationPlan.obligationInsert ? [obligationPlan.obligationInsert] : []
  const obligationUpdates = obligationPlan.obligationUpdate ? [obligationPlan.obligationUpdate] : []
  return {
    parts: rows
      .sort((a, b) => a.id.localeCompare(b.id))
      .flatMap(({ id, revision }) => [id, String(revision)]),
    obligationInserts: obligationInserts as NonNullable<
      TaskFlowIntentInput<'advance'>['obligationInserts']
    >,
    obligationUpdates: obligationUpdates as NonNullable<
      TaskFlowIntentInput<'advance'>['obligationUpdates']
    >,
  }
}

async function adoptAndRefreshWorkflowTask(
  row: CursorRow,
  task: WorkflowEvidenceInput['task'],
  context: WorkflowCursorContext,
  database: Database,
): Promise<CursorRow> {
  const workflowKey = row.workflow_key
  await adoptWorkflowTask(
    row,
    task,
    context.adoptionTaskRecordId ?? context.taskRecordId,
    database,
    context.taskFlowClient,
    context.taskStatusCategory,
  )
  if (row.workflow_key === workflowKey) return row
  return (await taskFlowReadStore(database, context.taskFlowClient).stageByRecordId(
    row.record_id,
  )) as CursorRow
}

function workflowTakeoverForAdvance(
  row: CursorRow,
  context: WorkflowCursorContext,
): { notice: string | null; fromMachineId: string | null } {
  if (!row.task_flow_record_id || !row.last_advanced_machine_id)
    return { notice: null, fromMachineId: null }
  const decision = decideWorkflowTakeover({
    currentMachineId: machineId(),
    holderMachineId: row.last_advanced_machine_id,
    recordRead: context.taskFlowRead?.status ?? 'not-attempted',
    recordRemedy:
      context.taskFlowRead?.status === 'unreachable' ? context.taskFlowRead.remedy : undefined,
    workflowKey: row.workflow_key,
  })
  const holderName =
    context.taskFlowRead?.status === 'reachable' && context.taskFlowRead.holder
      ? context.taskFlowRead.holder.displayName
      : row.last_advanced_machine_id
  if (decision.action === 'refuse')
    throw new Error(`workflow stage is held by ${holderName}; ${decision.remedy}`)
  return decision.action === 'take-over'
    ? { notice: workflowTakeoverNotice(holderName), fromMachineId: decision.fromMachineId }
    : { notice: null, fromMachineId: null }
}

function prepareWorkflowAdvanceRow(
  row: CursorRow,
  args: Record<string, string>,
  context: WorkflowCursorContext,
  evidence: WorkflowEvidenceInput,
  live: LiveCursorAutonomy | undefined,
  database: Database,
): void {
  refuseTerminalCursor(row)
  const resolvedArguments = resolveCursorArguments(row, args, database)
  row.args = resolvedArguments.encoded
  row.closed = resolvedArguments.closed
  refuseKeylessStepClose(row, evidence.task, database, live)
  if (!isFlowCursor(row)) refuseForeignKeylessCursor(row, context.session)
}

async function prepareAdvance(
  row: CursorRow,
  args: Record<string, string>,
  context: WorkflowCursorContext,
  evidence: WorkflowEvidenceInput,
  live: LiveCursorAutonomy | undefined,
  d: Database,
) {
  refuseUnsupportedFlow(row, 'next', { args })
  const originalFlow = isFlowCursor(row) ? { ...row } : undefined
  if (originalFlow) refuseHeldFlow(originalFlow, context.session)
  const takeover = workflowTakeoverForAdvance(row, context)
  prepareWorkflowAdvanceRow(row, args, context, evidence, live, d)
  row = await adoptAndRefreshWorkflowTask(row, evidence.task, context, d)
  return { row, takeover, originalFlow }
}

async function advanceFlowLease(
  row: FlowCursorRow | undefined,
  context: WorkflowCursorContext,
  d: Database,
) {
  let flowNotice: string | undefined
  const writeRow = row
    ? await renewOwnedFlow(row, context.session, d, context.taskFlowClient, (line) => {
        flowNotice = line
      })
    : undefined
  return { writeRow, flowNotice }
}

async function advanceClaimWarning(
  row: CursorRow,
  context: WorkflowCursorContext,
  database: Database,
  warning: string | null,
  nextOrdinal: number | null,
  flow: FlowCursorRow | undefined,
) {
  if (nextOrdinal !== null)
    return followAdvanceClaimWithWarning(
      row.project,
      row.workflow_key || null,
      context.session,
      database,
      warning,
    )
  const closedChange = await closeFinishedCursorChange(flow ?? row, context, database)
  return [warning, closedChange].filter(Boolean).join('\n')
}

async function nextWorkflowStepImpl(
  selected: CursorRow,
  args: Record<string, string>,
  note: string | undefined,
  context: WorkflowCursorContext,
  evidence: WorkflowEvidenceInput,
  ports: FloorEvidencePorts,
  d: Database = writableDb(),
  selfRuling?: WorkflowSelfRulingInput,
  outcome?: string,
  live?: LiveCursorAutonomy,
  taskLinkNotice?: string | null,
  resolveChange?: WorkflowChangeTreeResolver,
  stageExitPorts?: StageExitPorts,
  lifecycleAttemptPorts?: WorkflowLifecycleAttemptPorts,
): Promise<WorkflowAdvanceResult> {
  const { row, takeover, originalFlow } = await prepareAdvance(
    selected,
    args,
    context,
    evidence,
    live,
    d,
  )
  const composition = await cursorComposition(row, d, live, resolveChange)
  const step = composition.steps[row.ordinal]!
  refuseMissingCloseNote(note, step.n, step.slug)
  const close = await closeFloorsForStep(
    row,
    composition,
    evidence,
    ports,
    selfRuling,
    outcome,
    d,
    context.taskFlowClient,
    context.session,
    stageExitPorts,
  )
  refuseFinishWithLiveWriter(d, row, close.advance.ordinal === null, context.session)
  const closesText = close.advance.ordinal === null || step.needs.includes('workflow-text')
  const keptTextNotice = await unresolvedWorkflowTextReportForStage(
    row,
    closesText,
    d,
    context.taskFlowClient,
  )
  const { writeRow, flowNotice } = await advanceFlowLease(originalFlow, context, d)
  await writeBoundStageAttempt(
    row.args,
    step,
    context.session,
    close.outputs,
    row.project,
    d,
    lifecycleAttemptPorts,
  )
  const claimWarning = await persistWorkflowAdvance(
    row,
    composition,
    closesText,
    close.closed,
    note.trim(),
    outcome,
    close.floor,
    close.floors,
    close.advance,
    context,
    d,
    takeover.fromMachineId,
    close.selfRulingPlan,
    writeRow,
  )
  return renderStageAdvanceResult({
    row,
    composition,
    closed: close.closed,
    advance: close.advance,
    step,
    notices: [taskLinkNotice, keptTextNotice],
    selfRuling,
    selfRulingQuestionNumber: close.selfRulingQuestionNumber,
    database: d,
    client: context.taskFlowClient,
    live,
    takeoverNotice: flowNotice ?? takeover.notice,
    taskLinkNotice,
    keptTextNotice,
    claimWarning: await advanceClaimWarning(
      row,
      context,
      d,
      claimWarning,
      close.advance.ordinal,
      writeRow,
    ),
  })
}

export type WorkflowAdvanceResult = {
  text: string
  selfRulingQuestionNumber?: number
  cursorNumber: number
  cursorRecordId: string
  workflowKey: string | null
  finished: boolean
  stepSlug?: string
  stepTitle?: string
  closedStep: CatalogueStep
}

export async function nextWorkflowStep(
  selected: SelectableCursorRow,
  project: string,
  args: Record<string, string>,
  note: string | undefined,
  context: WorkflowCursorContext,
  d: Database = writableDb(),
  evidence: WorkflowEvidenceInput = {},
  ports: FloorEvidencePorts = productionFloorPorts(),
  selfRuling?: WorkflowSelfRulingInput,
  outcome?: string,
  live?: LiveCursorAutonomy,
  resolveChange?: WorkflowChangeTreeResolver,
  stageExitPorts?: StageExitPorts,
  lifecycleAttemptPorts?: WorkflowLifecycleAttemptPorts,
): Promise<WorkflowAdvanceResult> {
  refuseUnsupportedFlow(selected, 'next', { args })
  const taskLinkNotice = isFlowCursor(selected)
    ? null
    : await linkResolvedWorkflowTask(project, context, d)
  const checked = await reselectCursor(selected, args, context, d)
  return withReplayedFloorEvidenceAsync(ports, async (replayPorts) => {
    // A flow keeps the checked row, so its write refuses an attempt that changed meanwhile.
    const row = isFlowCursor(checked)
      ? structuredClone(checked)
      : ((await taskFlowReadStore(d, context.taskFlowClient).stageByRecordId(
          selected.record_id,
        )) as CursorRow)
    adoptLinkedTask(row, args, context)
    return nextWorkflowStepImpl(
      row,
      await suppliedCursorTreeArguments(row, args, d, resolveChange),
      note,
      context,
      evidence,
      replayPorts,
      d,
      selfRuling,
      outcome,
      live,
      taskLinkNotice,
      resolveChange,
      stageExitPorts,
      lifecycleAttemptPorts,
    )
  })
}

/** Abandons a cursor the close service selected. */
export async function abandonSelectedWorkflowCursorForClose(
  selected: SelectableCursorRow,
  reason: string | undefined,
  context: WorkflowCursorContext,
  d: Database,
  args: Record<string, string>,
): Promise<string> {
  refuseMissingAbandonReason(reason)
  refuseUnsupportedFlow(selected, 'abandon', { args })
  const abandon = async () =>
    abandonWorkflowCursor(await reselectCursor(selected, args, context, d), reason, context, d)
  return isFlowCursor(selected)
    ? abandon()
    : withLinkedWorkflowTask(selected.project, context, d, abandon)
}

export async function awaitWorkflowRuling(
  slug: string,
  project: string,
  mode: string,
  args: Record<string, string>,
  question: string | undefined,
  context: WorkflowCursorContext,
  d: Database = writableDb(),
  notify: (
    ...args: Parameters<typeof notifyWaitingItem>
  ) => void | Promise<void> = notifyWaitingItem,
  cursor?: number,
): Promise<CursorSummary & { questionId: number }> {
  const result = await awaitWorkflowRulingImpl(
    slug,
    project,
    mode,
    args,
    question,
    context,
    d,
    cursor,
  )
  await notify('workflow', result.cursorId, d)
  return result.summary
}
