// concern: record API snapshot client
/** Builds snapshot requests and follows the hosted snapshot cursor to completion. */

import { RECORD_SNAPSHOTS_PAGE_LIMIT } from '../../../shared/record-paging-contract.ts'
import type { RecordClientRequest, RecordWriteDestination } from './record-api-client-paths.ts'
import type { SnapshotKind } from './record-snapshots.ts'

type SnapshotItem = {
  id: string
  kind: SnapshotKind
  machineId: string
  payload: unknown
  takenAt: string
}

export function recordSnapshotClient(request: RecordClientRequest) {
  return {
    putSnapshot: (
      kind: SnapshotKind,
      input: { machineId: string; payload: unknown },
      destination: RecordWriteDestination,
    ): Promise<{ takenAt: string }> =>
      request(`/v1/snapshots/${kind}`, {
        method: 'PUT',
        body: JSON.stringify(input),
        ...destination,
      }),
    listSnapshots: async (): Promise<{ items: SnapshotItem[] }> => {
      const items: SnapshotItem[] = []
      let after: string | null = null
      do {
        const search = new URLSearchParams({ limit: String(RECORD_SNAPSHOTS_PAGE_LIMIT) })
        if (after) search.set('after', after)
        const page = await request<{ items: SnapshotItem[]; nextCursor: string | null }>(
          `/v1/snapshots?${search.toString()}`,
        )
        items.push(...page.items)
        after = page.nextCursor
      } while (after)
      return { items }
    },
  }
}
