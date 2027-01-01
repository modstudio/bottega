// concern: workflows
/** Preserves the legacy floor close path for cursors without a change. */

import type { Database } from 'bun:sqlite'
import { projectByName } from '../project/projects.ts'
import { isFlowCursor } from './flow-cursor-row.ts'
import type { CatalogueStep } from './step-catalogue-definition.ts'
import type { SelectableCursorRow, WorkflowCursorContext } from './workflow-cursor-selection.ts'
import type { WorkflowEvidenceInput } from './workflow-evidence-input.ts'
import {
  allowedCloseFloor,
  decideCloseFloors,
  type Floor,
  type FloorDecision,
} from './workflow-floor.ts'
import { applyFloorDecision } from './workflow-floor-apply.ts'
import type { FloorEvidencePorts } from './workflow-floor-evidence.ts'
import { selfRulingRefusal } from './workflow-self-ruling.ts'
import {
  type recordWorkflowSelfRuling,
  selfRulingQuestion,
  type WorkflowSelfRulingInput,
} from './workflow-self-ruling-mutation.ts'

export async function closeUnboundStep(input: {
  row: SelectableCursorRow
  currentStep: CatalogueStep & { resolvedAutonomy: { value: CatalogueStep['autonomy'] } }
  evidence: WorkflowEvidenceInput
  ports: FloorEvidencePorts
  selfRuling?: WorkflowSelfRulingInput
  outcome?: string
  finishing: boolean
  requireRuling: boolean
  database: Database
  client?: WorkflowCursorContext['taskFlowClient']
  session?: string | null
  arguments: Record<string, string>
}): Promise<{
  floors: Floor[]
  floor: Extract<FloorDecision, { action: 'allow' }>
  selfRulingPlan?: Parameters<typeof recordWorkflowSelfRuling>[0]
  selfRulingQuestionNumber?: number
}> {
  const floors = decideCloseFloors(input.currentStep, input.outcome, input.requireRuling)
  let selfRulingPlan: Parameters<typeof recordWorkflowSelfRuling>[0] | undefined
  let selfRulingQuestionNumber: number | undefined
  if (input.selfRuling) {
    if (input.evidence.ruling !== undefined)
      throw new Error('--self-ruling and --ruling are mutually exclusive')
    const refusal = selfRulingRefusal(
      input.currentStep.resolvedAutonomy.value,
      floors,
      input.selfRuling.basis.trim(),
      input.row.ordinal + 1,
      input.row.step_slug,
    )
    if (refusal) throw new Error(refusal)
    selfRulingPlan = {
      cursorId: input.row.record_id,
      projectId: projectByName(input.row.project, input.database)?.recordId ?? null,
      workflowKey: input.row.workflow_key,
      workflowTaskRecordId: input.row.task_record_id,
      flow: isFlowCursor(input.row),
      cursorOrdinal: input.row.ordinal,
      stepSlug: input.row.step_slug,
      stepTitle: input.currentStep.title,
      resolvedAutonomy: input.currentStep.resolvedAutonomy.value,
      floors,
      selfRuling: input.selfRuling,
    }
    selfRulingQuestionNumber = (await selfRulingQuestion(selfRulingPlan, input.database)).number
  }
  const floor = allowedCloseFloor(
    await applyFloorDecision(
      input.row,
      floors,
      input.outcome === undefined
        ? input.currentStep
        : { ...input.currentStep, closeOutcome: input.outcome },
      input.evidence,
      input.ports,
      input.finishing,
      input.database,
      input.client,
      input.requireRuling,
      selfRulingQuestionNumber,
      input.session,
      input.arguments,
    ),
    input.requireRuling,
    input.currentStep,
  )
  return { floors, floor, selfRulingPlan, selfRulingQuestionNumber }
}
