import type { CollectionLease } from '../../shared/collector-command-schema.ts'
import { trackerLegSource } from '../../shared/collector-leg-source.ts'
import { resolveHostedUrl } from '../../shared/hosted-url.ts'
import { collectLease, currentLiveWatcher } from './collect.ts'
import { trackerProjects } from './ingest/trackers.ts'
import { watcherRevision } from './service-revision.ts'
import type { UnreadableStoredLease } from './store-lease.ts'

export const COLLECT_LEGS = ['runs', 'transcripts', 'git', 'tasks']

export function collectionLeaseFacts(now = Date.now()): CollectionLease | UnreadableStoredLease {
  const lease = collectLease(now)
  if (lease && 'unreadable' in lease) return lease
  const watcher = currentLiveWatcher(now)
  const hosted = resolveHostedUrl() ? ['hosted outbox', 'hosted changes'] : []
  return {
    ...(lease
      ? { free: false, ...lease }
      : { free: true, holder: null, since: null, age: null, until: null }),
    watcher,
    revision: watcher ? watcherRevision(watcher.holder) : null,
    expectedCollectors: [...COLLECT_LEGS, ...hosted, ...trackerProjects().map(trackerLegSource)],
  }
}
