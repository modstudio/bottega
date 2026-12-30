// concern: lifecycle project references
/** Selects project reference operations by lifecycle storage authority. */
import type { Database } from 'bun:sqlite'
import { checkHostedLifecycleRekey } from '../database/lifecycle-rekey-preflight.ts'
import {
  emptyLifecycleProjectReferences,
  localLifecycleProjectReferences,
} from './record-lifecycle-local-project.ts'
import { currentRecordWriteDecision, throwIfRecordRefused } from './record-write-authority.ts'

export { LIFECYCLE_PROJECT_REFERENCES } from './record-lifecycle-local-project.ts'

export function lifecycleProjectReferenceStore(database: Database) {
  const authority = currentRecordWriteDecision(database)
  throwIfRecordRefused(authority)
  if (authority.verdict === 'local-authoritative')
    return { ...localLifecycleProjectReferences(database), checkRekey: () => {} }
  return {
    counts: emptyLifecycleProjectReferences,
    relink: emptyLifecycleProjectReferences,
    checkRekey: (projectId: string, name: string) =>
      checkHostedLifecycleRekey(database, projectId, name),
  }
}
