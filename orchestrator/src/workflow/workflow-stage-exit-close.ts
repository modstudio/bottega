// concern: workflows
/** Applies the stage-exit branch before any floor decision is reached. */

import type { Database } from 'bun:sqlite'
import { nowIso } from '../database/db.ts'
import { projectByName } from '../project/projects.ts'
import { passRefusal } from '../refusal-override/refusal-override-pass.ts'
import { overrideRemedy } from '../refusal-override/refusal-override-policy.ts'
import type { CatalogueStep } from './step-catalogue-definition.ts'
import { workflowCursorBoundChange } from './workflow-cursor-change-arguments.ts'
import type { WorkflowEvidenceInput } from './workflow-evidence-input.ts'
import { decideCloseFloors } from './workflow-floor.ts'
import { answeredRulingStageExitRemedy, gatherRuling } from './workflow-floor-evidence.ts'
import type { WorkflowLifecycleAttemptPorts } from './workflow-lifecycle-attempt.ts'
import { writeClosedStepLifecycleAttempt } from './workflow-lifecycle-attempt.ts'
import { productionWorkflowLifecycleAttemptPorts } from './workflow-lifecycle-attempt-ports.ts'
import { selfRulingRefusal } from './workflow-self-ruling.ts'
import {
  recordWorkflowSelfRuling,
  type WorkflowSelfRulingInput,
} from './workflow-self-ruling-mutation.ts'
import { decideStageExit, stageExitRefusal } from './workflow-stage-exit.ts'
import type { StageExitPorts } from './workflow-stage-exit-ports.ts'
import { productionWorkflowStageExitPorts } from './workflow-stage-exit-ports.ts'

type BoundStageCloseInput = {
  row: {
    args: string
    project: string
    record_id: string
    ordinal: number
    step_slug: string
    workflow_key: string
    task_record_id: string | null
  }
  currentStep: CatalogueStep & { resolvedAutonomy: { value: CatalogueStep['autonomy'] } }
  nextStep: CatalogueStep | null
  requireRuling: boolean
  evidence: WorkflowEvidenceInput
  selfRuling?: WorkflowSelfRulingInput
  outcome?: string
  session?: string | null
  arguments: Record<string, string>
  database: Database
  ports?: StageExitPorts
}

function prepareBoundSelfRuling(input: BoundStageCloseInput) {
  const floors = decideCloseFloors(input.currentStep, input.outcome, input.requireRuling)
  if (!input.selfRuling) return { floors, plan: undefined }
  const refusal = selfRulingRefusal(
    input.currentStep.resolvedAutonomy.value,
    floors,
    input.selfRuling.basis.trim(),
    input.row.ordinal + 1,
    input.row.step_slug,
  )
  if (refusal) throw new Error(refusal)
  return {
    floors,
    plan: {
      cursorId: input.row.record_id,
      projectId: projectByName(input.row.project, input.database)?.recordId ?? null,
      workflowKey: input.row.workflow_key,
      workflowTaskRecordId: input.row.task_record_id,
      cursorOrdinal: input.row.ordinal,
      stepSlug: input.row.step_slug,
      stepTitle: input.currentStep.title,
      resolvedAutonomy: input.currentStep.resolvedAutonomy.value,
      floors,
      selfRuling: input.selfRuling,
    },
  }
}

function passStageExitRefusal(
  decision: ReturnType<typeof decideStageExit>,
  row: BoundStageCloseInput['row'],
  database: Database,
): void {
  if (decision.action !== 'refuse') return
  if (decision.branch !== 'stage-fact') throw new Error(stageExitRefusal(decision))
  const subject = { kind: 'workflow-step', id: `${row.record_id}/${row.step_slug}` }
  if (passRefusal('workflow.stage-exit-unmet', subject, database)) return
  throw new Error(
    `${stageExitRefusal(decision)}\n${overrideRemedy('workflow.stage-exit-unmet', subject).text}`,
  )
}

export async function closeBoundStage(
  input: BoundStageCloseInput,
): Promise<{ outputs: string[]; selfRulingQuestionNumber?: number } | null> {
  const changeId = workflowCursorBoundChange(input.row.args)
  if (!changeId) return null
  const stage = input.currentStep.lifecycle
  if (!stage) throw new Error(`change-bound step ${input.currentStep.slug} has no lifecycle stage`)
  if (input.selfRuling && input.evidence.ruling !== undefined)
    throw new Error('--self-ruling and --ruling are mutually exclusive')
  const citedRuling =
    input.evidence.ruling === undefined
      ? undefined
      : await gatherRuling(
          input.evidence.ruling,
          input.row.record_id,
          input.row.ordinal + 1,
          input.row.step_slug,
          input.database,
        )
  const selfRuling = prepareBoundSelfRuling(input)
  const citedRulingId = citedRuling?.answered ? citedRuling.id : undefined
  const decisionOutputs = [
    ...(input.evidence.artifacts ?? []),
    ...(citedRulingId === undefined ? [] : [`ruling:${citedRulingId}`]),
    ...(input.selfRuling ? ['ruling:planned-self-ruling'] : []),
  ]
  const requiresRuling =
    input.currentStep.step === 'signoff' ||
    input.currentStep.operatorRuling === true ||
    (input.outcome !== undefined && input.currentStep.rulingOutcomes?.includes(input.outcome)) ||
    input.requireRuling
  const leavesStage = input.nextStep?.lifecycle !== stage
  const fact =
    leavesStage && stage !== 'plan'
      ? await (
          input.ports ?? productionWorkflowStageExitPorts(input.row.project, input.database)
        ).read({
          stage,
          changeId,
          project: input.row.project,
          cursorRecordId: input.row.record_id,
          session: input.session ?? null,
          workflowKey: input.row.workflow_key,
          branch: input.arguments.branch ?? null,
          worktree: input.arguments.worktree ?? null,
        })
      : undefined
  const decision = decideStageExit({
    stage,
    leavesStage,
    outputs: decisionOutputs,
    answeredRuling: citedRulingId !== undefined || input.selfRuling !== undefined,
    requiresRuling,
    rulingRemedy: answeredRulingStageExitRemedy,
    deferred: input.evidence.defer !== undefined,
    fact,
  })
  passStageExitRefusal(decision, input.row, input.database)
  const recordedSelfRuling = selfRuling.plan
    ? await recordWorkflowSelfRuling(selfRuling.plan, input.database)
    : undefined
  const rulingId = citedRulingId ?? recordedSelfRuling?.questionId
  const outputs = [
    ...(input.evidence.artifacts ?? []),
    ...(rulingId === undefined ? [] : [`ruling:${rulingId}`]),
    ...(input.outcome ? [`outcome:${input.outcome}`] : []),
  ]
  return { outputs, selfRulingQuestionNumber: recordedSelfRuling?.questionId }
}

export async function writeBoundStageAttempt(
  encodedArguments: string,
  step: CatalogueStep,
  session: string | null | undefined,
  outputs: string[],
  project: string,
  database: Database,
  ports?: WorkflowLifecycleAttemptPorts,
): Promise<void> {
  if (!workflowCursorBoundChange(encodedArguments)) return
  await writeClosedStepLifecycleAttempt({
    encodedArguments,
    step,
    session,
    outputs,
    now: nowIso(),
    ports: ports ?? productionWorkflowLifecycleAttemptPorts(project, database),
    strict: true,
  })
}
