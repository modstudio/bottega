// concern: workflow-floor-adapter
/** Gathers floor facts and applies prerequisite and evidence-floor decisions. */

import type { Database } from 'bun:sqlite'
import { nowIso } from '../database/db.ts'
import { passRefusal } from '../refusal-override/refusal-override-pass.ts'
import { overrideRemedy } from '../refusal-override/refusal-override-policy.ts'
import { isFlowCursor } from './flow-cursor-row.ts'
import { latestCursorImplementBranch } from './workflow-cursor-binding.ts'
import { cursorName, workflowCursorTakeoverRemedy } from './workflow-cursor-format.ts'
import type { SelectableCursorRow, WorkflowCursorContext } from './workflow-cursor-selection.ts'
import {
  currentStepActivatedAt,
  lastReturnAt,
  reentryBoundFloorInput,
} from './workflow-cursor-trail.ts'
import { foreignCursorOwner } from './workflow-cursor-transition.ts'
import {
  gatherChangeBuiltFact,
  gatherNoAcceptedFindingsFact,
} from './workflow-dispatch-waiver-evidence.ts'
import { descendantTaskFacts, selectEpicStartFloors } from './workflow-epic-floor.ts'
import type { WorkflowEvidenceInput } from './workflow-evidence-input.ts'
import { decideFloorSatisfaction, type Floor, type FloorDecision } from './workflow-floor.ts'
import type { FloorEvidencePorts } from './workflow-floor-evidence.ts'
import { gatherValidatedEvidence } from './workflow-floor-evidence-gather.ts'
import { invokeFloorEvidencePort } from './workflow-floor-evidence-replay.ts'
import { openWorkflowObligations } from './workflow-obligation-floor.ts'
import {
  type DispatchWaiverFact,
  isApplyFindingsStep,
  type StepRunObligation,
} from './workflow-run-obligation.ts'
import {
  gatherEarlierStepWorkflowRunChains,
  gatherLandedEarlierStepWorkflowRunChains,
  gatherWorkflowRunChains,
} from './workflow-run-obligation-evidence.ts'
import { readHubTaskChildren } from './workflow-task-reference.ts'

type FloorCursor = Pick<
  SelectableCursorRow,
  | 'id'
  | 'record_id'
  | 'project'
  | 'workflow_slug'
  | 'mode_slug'
  | 'workflow_key'
  | 'task_record_id'
  | 'args'
  | 'session_id'
  | 'created_at'
  | 'ordinal'
  | 'step_slug'
  | 'state'
  | 'closed'
>

export function refuseForeignKeylessCursor(row: FloorCursor, callerSession?: string | null): void {
  const foreignOwner = foreignCursorOwner(row, callerSession)
  if (!row.workflow_key && foreignOwner)
    throw new Error(
      `workflow cursor ${row.id} is owned by session ${foreignOwner}; a keyless cursor changes owner only through an explicit takeover. Take it over with: ${workflowCursorTakeoverRemedy(row, foreignOwner)}`,
    )
}

/** The run branch a close is measured on when its arguments name none. */
function unnamedRunBranch(
  row: FloorCursor,
  args: Record<string, string>,
  database: Database,
): string | null {
  if (args.branch?.trim() || args.worktree?.trim()) return null
  return latestCursorImplementBranch(database, row.record_id)
}

/** Never refuses here: the dispatch obligation does, after open runs and the epic and no-ship paths. */
function gatherChangeBuilt(
  row: FloorCursor,
  step: StepRunObligation,
  ports: FloorEvidencePorts,
  args: Record<string, string>,
  database: Database,
): { facts: DispatchWaiverFact[]; condition?: string } {
  if (!step.dispatchWaivedBy?.includes('change-built')) return { facts: [] }
  return invokeFloorEvidencePort(
    ports,
    'changeBuilt',
    gatherChangeBuiltFact,
    row.project,
    args,
    database,
    unnamedRunBranch(row, args, database),
  )
}

async function gatherDispatchWaiverFacts(
  row: FloorCursor,
  floors: Floor[],
  step: StepRunObligation,
  ports: FloorEvidencePorts,
  args: Record<string, string>,
  database: Database,
): Promise<{
  facts: DispatchWaiverFact[]
  refusal?: Extract<FloorDecision, { action: 'refuse' }>
}> {
  const facts: DispatchWaiverFact[] = []
  const checksReviewOwed = floors.some(({ kind }) => kind === 'review-owed')
  const gathersNoLensOwed = step.dispatchWaivedBy?.includes('no-lens-owed') ?? false
  const checksNoAcceptedFindings = isApplyFindingsStep(step)
  const runBranch =
    checksReviewOwed || gathersNoLensOwed || checksNoAcceptedFindings
      ? unnamedRunBranch(row, args, database)
      : null
  if (checksReviewOwed || gathersNoLensOwed) {
    const reviewOwed = await invokeFloorEvidencePort(
      ports,
      'reviewOwed',
      () => {
        throw new Error('floor evidence port reviewOwed has no implementation')
      },
      row.project,
      args,
      runBranch,
    )
    if (checksReviewOwed && reviewOwed.action === 'refuse') return { facts, refusal: reviewOwed }
    if (reviewOwed.noLensOwed) facts.push('no-lens-owed')
  }
  if (checksNoAcceptedFindings) {
    const gathered = invokeFloorEvidencePort(
      ports,
      'noAcceptedFindings',
      gatherNoAcceptedFindingsFact,
      row.project,
      args,
      database,
      runBranch,
    )
    if (gathered.action === 'refuse') return { facts, refusal: gathered }
    facts.push(...gathered.facts)
  }
  return { facts }
}

/** Passes a refusal that blocks a close only through the override entry; otherwise adds the override remedy to it. */
function passFloorRefusal(
  row: FloorCursor,
  decision: FloorDecision,
  database: Database,
): FloorDecision {
  if (decision.action !== 'refuse') return decision
  const subject = { kind: 'workflow-step', id: `${row.record_id}/${row.step_slug}` }
  if (passRefusal('workflow.floor-unmet', subject, database))
    return { action: 'allow', enforcement: 'floors', refs: [] }
  return {
    action: 'refuse',
    message: `${decision.message}\n${overrideRemedy('workflow.floor-unmet').text}`,
  }
}

export async function applyFloorDecision(
  ...args: Parameters<typeof decideFloorsForCursor>
): Promise<FloorDecision> {
  return passFloorRefusal(args[0], await decideFloorsForCursor(...args), args[6])
}

async function decideFloorsForCursor(
  row: FloorCursor,
  floors: Floor[],
  step: StepRunObligation,
  evidence: WorkflowEvidenceInput,
  ports: FloorEvidencePorts,
  finishing: boolean,
  database: Database,
  client?: WorkflowCursorContext['taskFlowClient'],
  requireRuling = false,
  selfRulingId?: number,
  callerSession?: string | null,
  composedArgs?: Record<string, string>,
  /** The target handles offered when closing an unbound handoff source. */
  changeArgs?: Record<string, string>,
): Promise<FloorDecision> {
  const foreignOwner = foreignCursorOwner(row, callerSession)
  const args = composedArgs ?? (JSON.parse(row.args) as Record<string, string>)
  const declaredEvidenceFloors = floors.filter(({ kind }) => kind !== 'review-owed')
  const taskRows = declaredEvidenceFloors.some(({ kind }) => kind === 'descendants-closed')
    ? await readDescendantTaskFacts(row.project, row.workflow_key)
    : []
  const evidenceFloors = selectEpicStartFloors(declaredEvidenceFloors, {
    workflow: row.workflow_slug,
    step: row.step_slug,
    flow: isFlowCursor(row)
      ? {
          change: row.position.change,
          attempts: row.position.attempt ? [row.position.attempt] : [],
        }
      : undefined,
    hasChildren: taskRows.some((task) => task.parentKey === row.workflow_key),
  })
  const waiver = await gatherDispatchWaiverFacts(row, floors, step, ports, args, database)
  if (waiver.refusal) return waiver.refusal
  const built = gatherChangeBuilt(row, step, ports, changeArgs ?? args, database)
  const stepActivatedAt = currentStepActivatedAt(
    row,
    cursorName(row.workflow_slug, row.mode_slug, row.workflow_key),
  )
  const returnedAt = isFlowCursor(row) ? lastReturnAt(row.closed) : undefined
  const validated = await gatherValidatedEvidence({
    cursorId: row.record_id,
    flow: isFlowCursor(row) ? row : undefined,
    cursorState: row.state,
    identity: {
      project: row.project,
      workflowKey: row.workflow_key,
      workflowTaskRecordId: row.task_record_id,
      branch: args.branch?.trim() || null,
      worktree: args.worktree?.trim() || null,
      session: row.session_id,
      createdAt: row.created_at,
      stepActivatedAt,
      returnedAt,
    },
    stepOrdinal: row.ordinal + 1,
    stepSlug: row.step_slug,
    floors: evidenceFloors,
    evidence,
    ports,
    d: database,
    taskFlowClient: client,
  })
  validated.className = evidence.className
  if (evidenceFloors.some(({ kind }) => kind === 'descendants-closed'))
    validated.descendants = descendantTaskFacts(row.workflow_key, taskRows)
  attachRunObligationEvidence(validated, row, step, stepActivatedAt, database, returnedAt)
  validated.metDispatchWaiverFacts = [...waiver.facts, ...built.facts]
  if (selfRulingId !== undefined)
    validated.ruling = {
      id: selfRulingId,
      answered: true,
      answeredByOperator: false,
      boundToCursor: true,
      boundToStep: true,
      answeredAt: nowIso(),
    }
  return decideFloorSatisfaction({
    floors: evidenceFloors,
    evidence: validated,
    enforcement: 'floors',
    finishing,
    openObligations: await openWorkflowObligations(
      row.record_id,
      database,
      client,
      isFlowCursor(row) ? row : undefined,
    ),
    workflowKey: row.workflow_key,
    cursorNumber: row.id,
    step: { ...step, changeBuiltCondition: built.condition },
    ...(foreignOwner
      ? { cursorTakeoverRemedy: workflowCursorTakeoverRemedy(row, foreignOwner) }
      : {}),
    ...reentryBoundFloorInput(requireRuling, row.closed, row.step_slug),
  })
}

type DescendantTaskFact = {
  key: string
  parentKey: string | null
  status: string | null
  statusCategory: string | null
}

/** Read each descendant set once without downloading the project's unrelated tasks. */
export async function readDescendantTaskFacts(
  project: string,
  root: string,
): Promise<DescendantTaskFact[]> {
  if (!root) return []
  const rows: DescendantTaskFact[] = []
  const pending = [root]
  const visited = new Set<string>()
  const discovered = new Set([root])
  while (pending.length) {
    const parent = pending.shift()!
    if (visited.has(parent)) continue
    visited.add(parent)
    const children = await readHubTaskChildren(project, parent)
    for (const child of children) {
      if (!child.key) continue
      if (discovered.has(child.key)) continue
      discovered.add(child.key)
      rows.push({
        key: child.key,
        parentKey: child.parent_key ?? null,
        status: child.status ?? null,
        statusCategory: child.status_category ?? null,
      })
      pending.push(child.key)
    }
  }
  return rows
}

function attachRunObligationEvidence(
  evidence: Parameters<typeof decideFloorSatisfaction>[0]['evidence'],
  row: FloorCursor,
  step: StepRunObligation,
  stepActivatedAt: string,
  database: Database,
  returnedAt?: string,
): void {
  if (step.dispatch === 'required') {
    evidence.dispatchRuns = gatherWorkflowRunChains(
      row.record_id,
      step.jobs,
      database,
      'binding',
      row.step_slug,
      stepActivatedAt,
      returnedAt,
    )
    if (isApplyFindingsStep(step)) {
      evidence.earlierStepRuns = gatherEarlierStepWorkflowRunChains(
        row.record_id,
        step.jobs,
        row.step_slug,
        stepActivatedAt,
        database,
        returnedAt,
      )
      evidence.landedEarlierStepRuns = gatherLandedEarlierStepWorkflowRunChains(
        evidence.earlierStepRuns,
        database,
      )
    }
  }
  if (step.judges?.length)
    evidence.judgedRuns = gatherWorkflowRunChains(
      row.record_id,
      step.judges,
      database,
      'declared-job',
      undefined,
      stepActivatedAt,
      returnedAt,
    )
}
