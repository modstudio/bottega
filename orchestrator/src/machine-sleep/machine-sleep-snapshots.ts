// concern: sleep snapshot inventory
/** Unifies the identity and name inventories for waking, labeling and retention. */

import type { HetznerClient, HetznerImage } from './hetzner-client.ts'
import {
  idSelector,
  MACHINE_LABEL_KEY,
  machineLabelMatches,
  namesSelector,
  sleepSnapshotSelector,
} from './machine-resource-labels.ts'

/** Includes name-only snapshots beside identified ones, so an older fallback is never hidden. */
export async function listMachineSleepSnapshots(
  client: Pick<HetznerClient, 'listImagesByLabel'>,
  machineId: string | undefined,
  names: readonly string[],
): Promise<HetznerImage[]> {
  const identified = machineId
    ? await client.listImagesByLabel(sleepSnapshotSelector(idSelector(machineId)))
    : []
  const labeledNames = identified.flatMap(({ labels }) => labels[MACHINE_LABEL_KEY] ?? [])
  const byName = namesSelector([...names, ...labeledNames])
  const named = byName ? await client.listImagesByLabel(sleepSnapshotSelector(byName)) : []
  const images = new Map<number, HetznerImage>()
  for (const image of [...named, ...identified]) {
    if (machineLabelMatches(image, machineId)) images.set(image.id, image)
  }
  return [...images.values()]
}
