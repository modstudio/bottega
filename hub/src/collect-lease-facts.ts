import type { CollectionLease } from '../../shared/collector-command-schema.ts'
import { trackerLegSource } from '../../shared/collector-leg-source.ts'
import { resolveHostedUrl } from '../../shared/hosted-url.ts'
import { COLLECT_LEGS, COLLECTION_LEGS, collectLease, currentLiveWatcher } from './collect.ts'
import { trackerCredentials, trackerRegistrations } from './ingest/trackers.ts'
import { projects } from './projects.ts'
import { watcherRevision } from './service-revision.ts'
import type { UnreadableStoredLease } from './store-lease.ts'

type LeaseDependencies = {
  hostedUrl?: typeof resolveHostedUrl
  trackerProjects?: typeof projects
  readCredentials?: Parameters<typeof trackerCredentials>[1]
}

export async function collectionLeaseFacts(
  now = Date.now(),
  dependencies: LeaseDependencies = {},
): Promise<CollectionLease | UnreadableStoredLease> {
  const lease = collectLease(now)
  if (lease && 'unreadable' in lease) return lease
  const watcher = currentLiveWatcher(now)
  const hosted = (dependencies.hostedUrl ?? resolveHostedUrl)()
    ? Object.values(COLLECTION_LEGS.hosted)
    : []
  const trackers = await Promise.all(
    trackerRegistrations((dependencies.trackerProjects ?? projects)()).map((tracker) =>
      tracker.source ? trackerCredentials(tracker.project, dependencies.readCredentials) : tracker,
    ),
  )
  const expectedCollectors: string[] = [...COLLECT_LEGS, ...hosted]
  const skippedCollectors: CollectionLease['skippedCollectors'] = []
  for (const tracker of trackers) {
    if ('skipped' in tracker)
      skippedCollectors.push({ project: tracker.project, reason: tracker.skipped })
    else expectedCollectors.push(trackerLegSource(tracker.project))
  }
  return {
    ...(lease
      ? { free: false, ...lease }
      : { free: true, holder: null, since: null, age: null, until: null }),
    watcher,
    revision: watcher ? watcherRevision(watcher.holder) : null,
    expectedCollectors,
    skippedCollectors,
  }
}
