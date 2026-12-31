// concern: lifecycle rekey preflight
/** Counts retained flows through the maintenance handle before a hosted project rekey. */
import type { Database } from 'bun:sqlite'
import { sameStore, withSynchronousDatabaseForMigrationStep } from './db.ts'

export function checkHostedLifecycleRekey(
  database: Database,
  projectId: string,
  name: string,
): void {
  const count = withSynchronousDatabaseForMigrationStep((maintenance) => {
    if (!sameStore(database.filename, maintenance.filename))
      throw new Error('cannot verify retained local flows on a different store')
    return maintenance
      .query<{ count: number }, [string]>(
        'SELECT COUNT(*) AS count FROM lifecycle_change WHERE project_id=?',
      )
      .get(projectId)!.count
  })
  if (count)
    throw new Error(
      `project ${name} has ${count} local lifecycle flow(s) that stay under its current project identity; hosted project rekey refused`,
    )
}
