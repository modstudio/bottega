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
  const live = matches.filter((match) => match.retired_at == null)
  if (live.length > 1)
    return {
      status: 'ambiguous',
      reason: `machine name ${requested} matches more than one machine; retry ${PLATFORM_SLUG} machine wake with a machine UUID`,
    }
  const match = live[0] ?? matches[0]
  if (!match) return { status: 'unknown' }
  if (match.retired_at != null)
    return {
      status: 'retired',
      reason: `machine ${requested} is retired; choose a joined machine with ${PLATFORM_SLUG} ssh list`,
    }
  return {
    status: 'found',
    machineId: match.id,
    shortName: match.short_name || requested,
    claimedNames: [],
  }
}

export const machineRetirementTargetSchema = z.union([z.string().uuid(), machineShortNameSchema])
export const machineRetirementMatchSchema = z.object({
  id: z.string().uuid(),
  shortName: z.string().nullable(),
  retired: z.boolean(),
})
export type MachineRetirementMatch = z.infer<typeof machineRetirementMatchSchema>
