// concern: local lifecycle project references
/** Counts and rewrites the project foreign keys of a local-only lifecycle store. */
import type { Database } from 'bun:sqlite'

export const LIFECYCLE_PROJECT_REFERENCES = [
  ['lifecycle_change', 'local lifecycle flow', 'project_id'],
  ['lifecycle_stage_attempt', 'local lifecycle stage attempt', 'project_id'],
  ['lifecycle_resource', 'local lifecycle resource', 'project_id'],
  ['lifecycle_claim', 'local lifecycle claim', 'project_id'],
] as const

type Table = (typeof LIFECYCLE_PROJECT_REFERENCES)[number][0]

export const emptyLifecycleProjectReferences = () =>
  Object.fromEntries(LIFECYCLE_PROJECT_REFERENCES.map(([table]) => [table, 0])) as Record<
    Table,
    number
  >

export function localLifecycleProjectReferences(database: Database) {
  return {
    counts(projectId: string): Record<Table, number> {
      return database
        .query<Record<Table, number>, [string]>(`
          SELECT
            (SELECT COUNT(*) FROM lifecycle_change WHERE project_id=?1) AS lifecycle_change,
            (SELECT COUNT(*) FROM lifecycle_stage_attempt WHERE project_id=?1) AS lifecycle_stage_attempt,
            (SELECT COUNT(*) FROM lifecycle_resource WHERE project_id=?1) AS lifecycle_resource,
            (SELECT COUNT(*) FROM lifecycle_claim WHERE project_id=?1) AS lifecycle_claim
        `)
        .get(projectId)!
    },
    relink(oldId: string, newId: string): Record<Table, number> {
      return {
        lifecycle_change: database
          .query('UPDATE lifecycle_change SET project_id=? WHERE project_id=?')
          .run(newId, oldId).changes,
        lifecycle_stage_attempt: database
          .query('UPDATE lifecycle_stage_attempt SET project_id=? WHERE project_id=?')
          .run(newId, oldId).changes,
        lifecycle_resource: database
          .query('UPDATE lifecycle_resource SET project_id=? WHERE project_id=?')
          .run(newId, oldId).changes,
        lifecycle_claim: database
          .query('UPDATE lifecycle_claim SET project_id=? WHERE project_id=?')
          .run(newId, oldId).changes,
      }
    },
  }
}
