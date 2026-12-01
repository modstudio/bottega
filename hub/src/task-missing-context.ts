// concern: task missing-context adapter
/** Enriches typed missing-task reads with register ownership and collector health. */

import { trackerLegSource } from '../../shared/collector-leg-source.ts'
import { missingTaskRefusal } from '../../shared/task-missing.ts'
import { collectorLegStates, collectorLegView } from './collector-leg-state.ts'
import { db } from './db.ts'
import { hostedChangeQuarantineSummary } from './hosted-change-quarantine.ts'
import { projects } from './projects.ts'
import { type MissingTaskError, projectOwningTaskKey } from './task-identity.ts'

export function enrichedMissingTaskError(cause: MissingTaskError, recordIdLookup: boolean): Error {
  if (recordIdLookup) return new Error(missingTaskRefusal(cause.key, undefined))
  const owner = projectOwningTaskKey(cause.key, projects())
  if (!owner) {
    const parsed = /^[A-Z][A-Z0-9]*-\d+$/.test(cause.key.toUpperCase())
    return new Error(missingTaskRefusal(cause.key, parsed ? null : undefined))
  }
  const source = trackerLegSource(owner.name)
  const leg = collectorLegView(
    collectorLegStates(),
    Date.now(),
    hostedChangeQuarantineSummary(db()),
  ).collectorLegs.find((candidate) => candidate.source === source)
  return new Error(missingTaskRefusal(cause.key, owner.name, leg))
}
