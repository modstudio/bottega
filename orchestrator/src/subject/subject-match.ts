/** Matches an id or an active name in a hosted subject catalogue. */
import { PLATFORM_SLUG } from '../../../shared/brand.ts'
import type { SubjectOutput } from '../../../shared/subjects.ts'

export function resolveHostedSubject(project: string, value: string, rows: SubjectOutput[]) {
  const byId = rows.find((row) => row.id === value)
  const named = rows.filter((row) => !row.retiredAt && row.name === value)
  if (byId) return byId
  if (named.length === 1) return named[0]!
  throw new Error(
    `cannot resolve subject ${JSON.stringify(value)} in project ${project}; run ${PLATFORM_SLUG} doc subject list ${project}`,
  )
}
