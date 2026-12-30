// concern: local lifecycle project references
/** Counts and rewrites the project foreign keys of a local-only lifecycle store. */
import type { Database } from 'bun:sqlite'

export function localLifecycleProjectReferences(database: Database) {
  return {
    counts(projectId: string) {
      return database
        .query<
          {
            lifecycle_change: number
            lifecycle_stage_attempt: number
            lifecycle_resource: number
            lifecycle_claim: number
          },
          [string]
        >(`
          SELECT
            (SELECT COUNT(*) FROM lifecycle_change WHERE project_id=?1) AS lifecycle_change,
            (SELECT COUNT(*) FROM lifecycle_stage_attempt WHERE project_id=?1) AS lifecycle_stage_attempt,
            (SELECT COUNT(*) FROM lifecycle_resource WHERE project_id=?1) AS lifecycle_resource,
            (SELECT COUNT(*) FROM lifecycle_claim WHERE project_id=?1) AS lifecycle_claim
        `)
        .get(projectId)!
    },
    relink(oldId: string, newId: string) {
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
