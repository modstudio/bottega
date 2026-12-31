// concern: local lifecycle numbers
/** Allocates project-local numbers for flows and legacy cursors inside their write transaction. */
import type { Database } from 'bun:sqlite'

export function nextLocalLifecycleNumber(database: Database, projectId: string): number {
  return database
    .query<{ number: number }, [string, string]>(`
    SELECT MAX(
      COALESCE((SELECT MAX(number) FROM workflow_cursor WHERE project_record_id=?), 0),
      COALESCE((SELECT MAX(number) FROM lifecycle_change WHERE project_id=?), 0)
    ) + 1 AS number
  `)
    .get(projectId, projectId)!.number
}
