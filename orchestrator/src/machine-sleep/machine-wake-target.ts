// concern: wake target resolution
/** Resolves typed names while keeping record failures distinct from an unknown name. */

import { hasRecordIdShape } from '../../../shared/record-id.ts'
import { shortNameRefusal } from '../record/machine-name.ts'
import type { MachineNameResolution } from '../record/machine-name-resolution.ts'

export type WakeTarget = {
  requested: string
  machineId?: string
  shortName?: string
  claimedNames?: readonly string[]
  lookupFailure?: string
}

export function wakeTargetNames(target: WakeTarget): string[] {
  return [target.shortName, ...(target.claimedNames ?? [])].filter((name) => name !== undefined)
}

export function wakeTargetRefusal(value: string): string | null {
  return hasRecordIdShape(value) ? null : shortNameRefusal(value)
}

export async function resolveWakeTarget(
  requested: string,
  resolveName: (name: string) => Promise<MachineNameResolution>,
): Promise<WakeTarget> {
  if (hasRecordIdShape(requested)) return { requested, machineId: requested }
  let result: MachineNameResolution
  try {
    result = await resolveName(requested)
  } catch (error) {
    return {
      requested,
      shortName: requested,
      lookupFailure: `the record could not be read: ${error instanceof Error ? error.message : String(error)}`,
    }
  }
  switch (result.status) {
    case 'found':
      return {
        requested,
        machineId: result.machineId,
        shortName: result.shortName,
        claimedNames: [requested, ...result.claimedNames],
      }
    case 'unknown':
      return {
        requested,
        shortName: requested,
        lookupFailure: `machine name ${requested} is unknown`,
      }
    case 'ambiguous':
    case 'retired':
      throw new Error(result.reason)
  }
}
