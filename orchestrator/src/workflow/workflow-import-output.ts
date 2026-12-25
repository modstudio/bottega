// concern: workflow-import-output
/** Formats the per-item outcomes of a workflow tree import. */
import type { WorkflowTreeImportResult } from './workflow-tree-store.ts'

export function workflowImportLines(result: WorkflowTreeImportResult): string[] {
  return [
    ...(result.warnings ?? []).map(
      ({ owner, slug, field, value }) =>
        `warning: ${owner} "${slug}" ${field} names "${value}", which this binary does not know; the draft is kept, and promotion refuses it until code that knows "${value}" is installed`,
    ),
    result.catalogue.status === 'created'
      ? `catalogue: created draft ${result.catalogue.n}`
      : 'catalogue: no change',
    ...result.workflowOutcomes
      .sort((left, right) => left.slug.localeCompare(right.slug))
      .map((outcome) =>
        outcome.status === 'created'
          ? `${outcome.slug}: created draft ${outcome.n}`
          : `${outcome.slug}: no change`,
      ),
  ]
}
