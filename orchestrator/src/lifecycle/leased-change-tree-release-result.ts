// concern: reporting a change-tree release held by a live lease

import { PLATFORM_SLUG } from '../../../shared/brand.ts'
import type { LifecycleChangeRecord } from '../../../shared/lifecycle-contract.ts'
import type { ReconcilePassResult } from './reconciler.ts'

/** Keep a leased tree while naming the hosted owner that blocked its release. */
export function leasedChangeTreeReleaseResult(
  change: Pick<
    LifecycleChangeRecord,
    'id' | 'taskKey' | 'ownerSession' | 'ownerMachine' | 'leaseUntil'
  >,
): ReconcilePassResult {
  const owner = [change.ownerSession, change.ownerMachine].filter(Boolean).join(' on ')
  const until = change.leaseUntil ? ` until ${change.leaseUntil}` : ''
  return {
    durationMs: 0,
    cwdScanMs: 0,
    outcomes: { keep: 1 },
    maintenance: [],
    reports: [
      {
        changeId: change.id,
        changeKey: change.taskKey ?? change.id,
        kind: 'keep',
        reason: `leased by ${owner || 'another session'}${until}`,
        remedy: `${PLATFORM_SLUG} change reconcile ${change.taskKey ?? change.id}`,
      },
    ],
  }
}
