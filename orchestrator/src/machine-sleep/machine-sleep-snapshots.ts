// concern: sleep snapshot inventory
/** Unifies the owner's identity and name inventories before labeling or retention. */

import type { HetznerClient, HetznerImage } from './hetzner-client.ts'
import {
  idSelector,
  machineLabelMatches,
  namesSelector,
  sleepSnapshotSelector,
} from './machine-resource-labels.ts'

export async function listMachineSleepSnapshots(
  client: Pick<HetznerClient, 'listImagesByLabel'>,
  machineId: string,
  names: readonly string[],
): Promise<HetznerImage[]> {
  const byName = namesSelector(names)
  const [identified, named] = await Promise.all([
    client.listImagesByLabel(sleepSnapshotSelector(idSelector(machineId))),
    byName ? client.listImagesByLabel(sleepSnapshotSelector(byName)) : [],
  ])
  const images = new Map<number, HetznerImage>()
  for (const image of [...named, ...identified]) {
    if (machineLabelMatches(image, machineId)) images.set(image.id, image)
  }
  return [...images.values()]
}
