// concern: machine identity on provider resources
/** Builds selectors and merges machine identity into provider labels. */

import { PLATFORM_SLUG } from '../../../shared/brand.ts'
import { shortNameRefusal } from '../record/machine-name.ts'

export const MACHINE_LABEL_KEY = `${PLATFORM_SLUG}-machine`
export const MACHINE_ID_LABEL_KEY = `${PLATFORM_SLUG}-machine-id`
export const PURPOSE_LABEL_KEY = `${PLATFORM_SLUG}-purpose`

type Labels = Record<string, string>
type Labeled = { labels: Labels }

export function machineLabels(machineId?: string, shortName?: string): Labels {
  return {
    ...(machineId ? { [MACHINE_ID_LABEL_KEY]: machineId } : {}),
    ...(shortName ? { [MACHINE_LABEL_KEY]: shortName } : {}),
  }
}

export function machineLabelsUpdate(
  labels: Labels,
  machineId: string,
  shortName: string,
): Labels | null {
  const next = machineLabels(machineId, shortName)
  return Object.entries(next).every(([key, value]) => labels[key] === value)
    ? null
    : { ...labels, ...next }
}

export function idSelector(machineId: string): string {
  return `${MACHINE_ID_LABEL_KEY}=${machineId}`
}

export function namesSelector(names: readonly string[]): string | null {
  const unique = [...new Set(names.filter((name) => !shortNameRefusal(name)))]
  if (!unique.length) return null
  return unique.length === 1
    ? `${MACHINE_LABEL_KEY}=${unique[0]}`
    : `${MACHINE_LABEL_KEY} in (${unique.join(',')})`
}

export function sleepSnapshotSelector(selector: string): string {
  return `${selector},${PURPOSE_LABEL_KEY}=sleep`
}

export function machineLabelMatches({ labels }: Labeled, machineId?: string): boolean {
  const id = labels[MACHINE_ID_LABEL_KEY]
  return machineId === undefined || id === undefined || id === machineId
}
