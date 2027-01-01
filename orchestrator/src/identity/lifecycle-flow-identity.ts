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

/** selectLifecycleRound in SQL, used before the page cap so an earlier attempt cannot occupy a list slot. */
export const activeRoundSql = `NOT EXISTS (
  SELECT 1 FROM lifecycle_change newer
  WHERE newer.project_id=c.project_id AND newer.number=c.number AND
    ((newer.outcome IS NULL AND c.outcome IS NOT NULL) OR
     ((newer.outcome IS NULL)=(c.outcome IS NULL) AND newer.attempt>c.attempt))
)`

export const roundTextIdentitySql = `JOIN lifecycle_change selected
  ON selected.id=? AND selected.project_id=c.project_id
  AND (selected.number=c.number OR selected.id=c.id)`

export const roundSuccessorSql =
  'SELECT * FROM lifecycle_change WHERE id=? AND project_id=? AND number=? AND attempt>?'
