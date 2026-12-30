// concern: lifecycle project references
/** Selects project reference operations by lifecycle storage authority. */
import type { Database } from 'bun:sqlite'
import { checkHostedLifecycleRekey } from '../database/lifecycle-rekey-preflight.ts'
import { localLifecycleProjectReferences } from './record-lifecycle-local-project.ts'
import { currentRecordWriteDecision, throwIfRecordRefused } from './record-write-authority.ts'

export const LIFECYCLE_PROJECT_REFERENCES = [
  ['lifecycle_change', 'local lifecycle flow', 'project_id'],
  ['lifecycle_stage_attempt', 'local lifecycle stage attempt', 'project_id'],
  ['lifecycle_resource', 'local lifecycle resource', 'project_id'],
  ['lifecycle_claim', 'local lifecycle claim', 'project_id'],
] as const

function emptyReferences() {
  return {
    lifecycle_change: 0,
    lifecycle_stage_attempt: 0,
    lifecycle_resource: 0,
    lifecycle_claim: 0,
  }
}

export function lifecycleProjectReferenceStore(database: Database) {
  const authority = currentRecordWriteDecision(database)
  throwIfRecordRefused(authority)
  if (authority.verdict === 'local-authoritative')
    return { ...localLifecycleProjectReferences(database), checkRekey: () => {} }
  return {
    counts: emptyReferences,
    relink: emptyReferences,
    checkRekey: (projectId: string, name: string) =>
      checkHostedLifecycleRekey(database, projectId, name),
  }
}
