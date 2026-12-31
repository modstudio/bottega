// concern: immutable workflow and catalogue versions
import type { Database } from 'bun:sqlite'
import type { StepCatalogueDefinition } from './step-catalogue-definition.ts'
import type { WorkflowDefinition } from './workflow-definition.ts'

export function showPinnedWorkflow(recordId: string, d: Database) {
  const row = findPinnedWorkflow(recordId, d)
  if (!row) throw new Error(`pinned workflow version ${recordId} does not exist`)
  return row
}

export function findPinnedWorkflow(recordId: string, d: Database) {
  const row = d
    .query(
      'SELECT v.*,w.slug FROM workflow_version v JOIN workflow w ON w.record_id=v.workflow_record_id WHERE v.record_id=?',
    )
    .get(recordId) as
    | ({ definition: string; slug: string; n: number } & Record<string, unknown>)
    | null
  return row && { ...row, definition: JSON.parse(row.definition) as WorkflowDefinition }
}

export function readPinnedStepCatalogue(recordId: string, d: Database) {
  const row = findPinnedStepCatalogue(recordId, d)
  if (!row) throw new Error(`pinned step catalogue version ${recordId} does not exist`)
  return row
}

export function findPinnedStepCatalogue(recordId: string, d: Database) {
  const row = d
    .query(
      'SELECT v.*,i.slug FROM step_catalogue_version v JOIN step_catalogue i ON i.record_id=v.catalogue_record_id WHERE v.record_id=?',
    )
    .get(recordId) as ({ definition: string; n: number } & Record<string, unknown>) | null
  return (
    row && {
      ...row,
      definition: JSON.parse(row.definition) as StepCatalogueDefinition,
    }
  )
}
