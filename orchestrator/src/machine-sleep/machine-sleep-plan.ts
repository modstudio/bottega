// concern: machine sleep snapshot retention policy
/** Selects obsolete snapshots without performing provider actions. */

import type { HetznerImage } from './hetzner-client.ts'
import { requireValidSnapshotRetention } from './machine-sleep-config.ts'

export function snapshotsToDelete(
  images: readonly HetznerImage[],
  newSnapshotId: number,
  keep: number,
): number[] {
  requireValidSnapshotRetention(keep)
  const newest = [...images].sort((a, b) => Date.parse(b.created) - Date.parse(a.created))
  const newSnapshot = newest.find((image) => image.id === newSnapshotId)
  if (!newSnapshot) throw new Error(`new snapshot ${newSnapshotId} is absent from retention input`)
  const retainedIds = new Set([
    newSnapshotId,
    ...newest
      .filter((image) => image.id !== newSnapshotId && image.status === 'available')
      .slice(0, keep - 1)
      .map((image) => image.id),
  ])
  return newest.flatMap((image) => (retainedIds.has(image.id) ? [] : [image.id]))
}
