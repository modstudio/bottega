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

function references(count: (table: Table, column: 'project_id') => number) {
  return Object.fromEntries(
    LIFECYCLE_PROJECT_REFERENCES.map(([table, , column]) => [table, count(table, column)]),
  ) as Record<Table, number>
}

export const emptyLifecycleProjectReferences = () => references(() => 0)

const countColumns = LIFECYCLE_PROJECT_REFERENCES.map(
  ([table, , column]) => `(SELECT COUNT(*) FROM ${table} WHERE ${column}=?1) AS ${table}`,
).join(', ')

export function localLifecycleProjectReferences(database: Database) {
  return {
    counts(projectId: string) {
      return database
        .query<Record<Table, number>, [string]>(`SELECT ${countColumns}`)
        .get(projectId)!
    },
    relink(oldId: string, newId: string) {
      return references((table, column) => {
        const updateProjectReference = `UPDATE ${table} SET ${column}=? WHERE ${column}=?`
        return database.query(updateProjectReference).run(newId, oldId).changes
      })
    },
  }
}
