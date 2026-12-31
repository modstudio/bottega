// concern: project-scoped lifecycle number resolution
import type { SQL } from 'bun'

export const localLifecycleNumberIdentity = `
  (? IS NULL OR id IN (
    SELECT id FROM lifecycle_change WHERE project_id=? AND number=?
  ))
`

export function hostedLifecycleNumberIdentity(tx: SQL, projectId: string, number?: number) {
  return number === undefined
    ? tx`TRUE`
    : tx`id IN (SELECT id FROM lifecycle_change WHERE project_id=${projectId}::uuid AND number=${number})`
}
