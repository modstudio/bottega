// concern: workflows
/**
 * Reads what the record holds about one workflow text and writes a text back through the
 * attach-text write. Must not decide what happens to a document.
 */
import type { Database } from 'bun:sqlite'
import { writeTransaction } from '../database/db.ts'
import { RecordApiRequestError } from '../record/record-api-client-response.ts'
import type { RecordTaskFlowClient } from '../record/record-api-client-task-flow.ts'
import {
  taskFlowWriteTarget,
  writeHostedTaskFlow,
} from '../record/record-task-flow-write-client.ts'
import { taskFlowRequestId } from '../record/record-task-flow-write-contract.ts'
import { taskFlowLocalStore, taskFlowReadStore } from './task-flow-store.ts'
import type { TaskFlowStageCursorRow } from './task-flow-store-types.ts'
import { decideStepPlan, storedStepPlan } from './workflow-step-plan.ts'
import { expandWorkflowModeSteps } from './workflow-step-sequences.ts'
import type { StepCopyLink, StepCopyStage } from './workflow-text-restore-decision.ts'
import { selectCatalogueVersion, showPinnedWorkflow } from './workflow-version-selection.ts'

type RestoredText = {
  textId: string
  project: string
  stageRecordId: string
  stepOrdinal: number
  stepSlug: string
  body: string
  createdAt: string
}

export type StepTextRecordPorts = {
  link(textId: string): Promise<StepCopyLink | null>
  heldBody(textId: string): Promise<string | null>
  stage(stageRecordId: string): Promise<{ project: string; stage: StepCopyStage }>
  write(text: RestoredText): Promise<void>
  /** True when the record could not be reached, so no further entry can be judged. */
  unreachable(error: unknown): boolean
}

/** The steps the stage itself runs, in order, from its pinned definition and recorded plan. */
function stageStepSlugs(row: TaskFlowStageCursorRow, database: Database): string[] {
  const workflow = showPinnedWorkflow(row.workflow_version_record_id, database)
  const catalogue = selectCatalogueVersion(
    { catalogueVersionRecordId: row.catalogue_version_record_id },
    database,
    null,
  )
  const mode = workflow.definition.modes.find(({ slug }) => slug === row.mode_slug)
  if (!mode) throw new Error(`its workflow version has no mode ${row.mode_slug}`)
  return decideStepPlan({
    workflow: row.workflow_slug,
    mode: mode.slug,
    project: row.project,
    entries: expandWorkflowModeSteps(mode.steps, catalogue.definition.sequences ?? []),
    catalogueSteps: catalogue.definition.steps,
    recorded: storedStepPlan(row.step_plan),
    previewOnly: true,
  }).entries.map(({ slug }) => slug)
}

const unreachable = (error: unknown): boolean =>
  error instanceof RecordApiRequestError && error.kind === 'unreachable'

export function stepTextRecordPorts(
  database: Database,
  client?: RecordTaskFlowClient,
): StepTextRecordPorts {
  const reads = taskFlowReadStore(database, client)
  return {
    async link(textId) {
      const copy = await reads.textCopy(textId)
      return copy
        ? {
            documentReference: copy.task_document_reference,
            stageRecordId: copy.cursor_record_id,
            copiedAt: copy.copied_at,
          }
        : null
    },
    heldBody: async (textId) => (await reads.textByRecordId(textId))?.body ?? null,
    async stage(stageRecordId) {
      try {
        const row = await reads.stageByRecordId(stageRecordId)
        if (!row) throw new Error(`workflow stage ${stageRecordId} is not in the record`)
        return { project: row.project, stage: { stepSlugs: stageStepSlugs(row, database) } }
      } catch (error) {
        if (unreachable(error)) throw error
        return { project: '', stage: { unreadable: (error as Error).message } }
      }
    },
    async write({ textId, project, ...text }) {
      const input = {
        requestId: taskFlowRequestId('attach-text', [textId]),
        rows: [{ id: textId, ...text }],
      }
      const hosted = await writeHostedTaskFlow(
        'attach-text',
        input,
        taskFlowWriteTarget(project, database),
        client,
      )
      writeTransaction(() => {
        taskFlowLocalStore(database).write('attach-text', input, hosted)
      }, database)
    },
    unreachable,
  }
}
