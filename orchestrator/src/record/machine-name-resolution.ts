// concern: hosted machine name resolution contract
/** Defines the bounded lookup result shared by the record plane and callers. */

import { z } from 'zod'
import { PLATFORM_SLUG } from '../../../shared/brand.ts'
import { shortNameRefusal } from './machine-name.ts'

export const MACHINE_NAME_CLAIM_LIMIT = 100

export const machineShortNameSchema = z.string().refine((name) => !shortNameRefusal(name))

export const machineNameResolutionSchema = z.discriminatedUnion('status', [
  z.object({
    status: z.literal('found'),
    machineId: z.string().uuid(),
    shortName: machineShortNameSchema,
    claimedNames: z.array(machineShortNameSchema).max(MACHINE_NAME_CLAIM_LIMIT),
  }),
  z.object({ status: z.literal('unknown') }),
  z.object({ status: z.literal('ambiguous'), reason: z.string() }),
  z.object({ status: z.literal('retired'), reason: z.string() }),
])

export type MachineNameResolution = z.infer<typeof machineNameResolutionSchema>

export type HostedNameMatch = { id: string; short_name: string | null; retired_at: unknown }

export function decideMachineNameResolution(
  requested: string,
  matches: readonly HostedNameMatch[],
): MachineNameResolution {
  if (matches.length > 1)
    return {
      status: 'ambiguous',
      reason: `machine name ${requested} matches more than one machine; retry ${PLATFORM_SLUG} machine wake with a machine UUID`,
    }
  const match = matches[0]
  if (!match) return { status: 'unknown' }
  if (match.retired_at != null)
    return {
      status: 'retired',
      reason: `machine ${requested} is retired; choose a joined machine with ${PLATFORM_SLUG} ssh list`,
    }
  if (!match.short_name)
    throw new Error(
      `machine ${match.id} has no hosted short name; run ${PLATFORM_SLUG} machine update on it`,
    )
  return { status: 'found', machineId: match.id, shortName: match.short_name, claimedNames: [] }
}
