// concern: provider resource lookup for waking
/** Prefers identity labels and falls back to compatible name-labeled resources. */

import { PLATFORM_SLUG } from '../../../shared/brand.ts'
import { hasRecordIdShape } from '../../../shared/record-id.ts'
import type { HetznerImage } from './hetzner-client.ts'
import {
  idSelector,
  MACHINE_ID_LABEL_KEY,
  MACHINE_LABEL_KEY,
  machineLabelMatches,
  machineLabels,
  namesSelector,
  PURPOSE_LABEL_KEY,
} from './machine-resource-labels.ts'
import { type WakeTarget, wakeTargetNames } from './machine-wake-target.ts'

type Labels = Record<string, string>

export async function findWakeResources<T extends { labels: Labels }>(
  target: WakeTarget,
  list: (selector: string) => Promise<T[]>,
  resourceLabels?: Labels,
): Promise<T[]> {
  if (target.machineId) {
    const identified = await list(idSelector(target.machineId))
    if (identified.length) return identified
  }
  const resourceName = resourceLabels?.[MACHINE_LABEL_KEY]
  const names = [...wakeTargetNames(target), ...(resourceName ? [resourceName] : [])]
  const selector = namesSelector(names)
  if (!selector) return []
  const results = (await list(selector)).filter((item) =>
    machineLabelMatches(item, target.machineId),
  )
  return results.sort(
    (a, b) =>
      names.indexOf(a.labels[MACHINE_LABEL_KEY]!) - names.indexOf(b.labels[MACHINE_LABEL_KEY]!),
  )
}

export function recreatedServerIdentity(target: WakeTarget, snapshot: HetznerImage) {
  const labeledId = snapshot.labels[MACHINE_ID_LABEL_KEY]
  const machineId =
    target.machineId ?? (labeledId && hasRecordIdShape(labeledId) ? labeledId : undefined)
  const shortName = target.shortName ?? snapshot.labels[MACHINE_LABEL_KEY]
  const labels = { ...snapshot.labels }
  delete labels[PURPOSE_LABEL_KEY]
  delete labels['server-type']
  delete labels.location
  return {
    name: shortName || `${PLATFORM_SLUG}-${machineId?.slice(0, 8)}`,
    labels: { ...labels, ...machineLabels(machineId, shortName) },
  }
}
