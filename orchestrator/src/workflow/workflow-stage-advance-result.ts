// concern: workflows
/** Renders the result after one stage advance has persisted. */

import type { Database } from 'bun:sqlite'
import type { CatalogueStep } from './step-catalogue-definition.ts'
import {
  renderPersistedWorkflowAdvanceResult,
  workflowAdvanceResultText,
} from './workflow-cursor-result.ts'
import type { SelectableCursorRow, WorkflowCursorContext } from './workflow-cursor-selection.ts'
import type { CursorTrailEntry } from './workflow-cursor-trail.ts'
import type { decideConditionalAdvance } from './workflow-cursor-transition.ts'
import type { WorkflowSelfRulingInput } from './workflow-self-ruling-mutation.ts'
import type { composeWorkflow } from './workflows.ts'

export async function renderStageAdvanceResult(input: {
  row: SelectableCursorRow
  composition: ReturnType<typeof composeWorkflow>
  closed: CursorTrailEntry[]
  advance: ReturnType<typeof decideConditionalAdvance>
  step: CatalogueStep & { n: number }
  notices: Array<string | null | undefined>
  selfRuling?: WorkflowSelfRulingInput
  selfRulingQuestionNumber?: number
  database: Database
  client?: WorkflowCursorContext['taskFlowClient']
  live?: Parameters<typeof renderPersistedWorkflowAdvanceResult>[0]['live']
  takeoverNotice: string | null
  taskLinkNotice?: string | null
  keptTextNotice: string
  claimWarning?: string | null
}) {
  const rendered = await renderPersistedWorkflowAdvanceResult({
    row: input.row,
    composition: input.composition,
    closed: input.closed,
    advance: input.advance,
    closedStep: input.step,
    notices: input.notices,
    slug: input.row.workflow_slug,
    project: input.row.project,
    mode: input.row.mode_slug ?? 'default',
    selfRuling: input.selfRuling,
    d: input.database,
    client: input.client,
    live: input.live,
  })
  const activeStep =
    input.advance.ordinal === null ? undefined : input.composition.steps[input.advance.ordinal]
  return {
    text: workflowAdvanceResultText({
      takeoverNotice: [
        input.takeoverNotice,
        activeStep && input.composition.cursorBinding?.treeNotice,
      ]
        .filter(Boolean)
        .join('\n'),
      rendered,
      taskLinkNotice: input.taskLinkNotice,
      keptTextNotice: input.keptTextNotice,
      claimWarning: input.claimWarning ?? null,
    }),
    selfRulingQuestionNumber: input.selfRulingQuestionNumber,
    cursorNumber: input.row.id,
    cursorRecordId: input.row.record_id,
    workflowKey: input.row.workflow_key || null,
    finished: input.advance.ordinal === null,
    stepSlug: activeStep?.slug,
    stepTitle: activeStep?.title,
    closedStep: input.step,
  }
}
