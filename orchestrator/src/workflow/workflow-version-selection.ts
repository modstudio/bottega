// concern: workflow version selection
/** Keeps cursor-pinned record-id lookups distinct from current version selection. */
import type { Database } from 'bun:sqlite'
import { PLATFORM_SLUG } from '../../../shared/brand.ts'
import {
  importableStepCatalogueErrors,
  selectedStepCatalogue,
  showPinnedStepCatalogue,
} from './step-catalogue.ts'
import type { WorkflowDefinition } from './workflow-definition.ts'
import type { StepPlan } from './workflow-step-plan.ts'

export type WorkflowSelection = {
  version?: number
  versionRecordId?: string
  catalogueVersion?: number
  catalogueVersionRecordId?: string
  mode?: string
  /** A cursor's recorded step choices; null is a cursor from before they were recorded. */
  stepPlan?: StepPlan | null
  /** A composition read only for its shape before the cursor is known; never refuses a step list. */
  previewOnly?: boolean
}

export type WorkflowNeeds = {
  mode?: { slug: string; title: string; entry: string }[]
  arguments?: { name: string; description: string }[]
}

export function showPinnedWorkflow(recordId: string, d: Database) {
  const row = d
    .query(
      'SELECT v.*,w.slug FROM workflow_version v JOIN workflow w ON w.record_id=v.workflow_record_id WHERE v.record_id=?',
    )
    .get(recordId) as ({ definition: string } & Record<string, unknown>) | null
  if (!row) throw new Error(`pinned workflow version ${recordId} does not exist`)
  return { ...row, definition: JSON.parse(row.definition) as WorkflowDefinition }
}

export function selectWorkflowVersion<T>(
  selection: WorkflowSelection,
  d: Database,
  current: () => T,
): T {
  return selection.versionRecordId
    ? (showPinnedWorkflow(selection.versionRecordId, d) as T)
    : current()
}

/** A draft may hold values only its branch's code declares; this binary cannot run those. */
function refuseUnrunnableDraft(catalogue: ReturnType<typeof selectedStepCatalogue>): void {
  if (catalogue.status !== 'draft') return
  const { unknownValues } = importableStepCatalogueErrors(catalogue.definition)
  if (!unknownValues.length) return
  const named = unknownValues
    .map(({ step, field, value }) => `- step "${step}" ${field} names "${value}"`)
    .join('\n')
  throw new Error(
    `step catalogue draft ${catalogue.n} holds values this binary does not know:\n${named}\n` +
      `compose from production by omitting the catalogue version, or install code that knows them with \`${PLATFORM_SLUG} machine update\` once it has landed`,
  )
}

export function selectCatalogueVersion(
  selection: WorkflowSelection,
  d: Database,
  spaceId: string | null,
) {
  if (selection.catalogueVersionRecordId)
    return showPinnedStepCatalogue(selection.catalogueVersionRecordId, d)
  const catalogue = selectedStepCatalogue(selection.catalogueVersion, d, spaceId)
  refuseUnrunnableDraft(catalogue)
  return catalogue
}
