// concern: hosted machine name resolution contract
/** Defines the bounded lookup result shared by the record plane and callers. */

import { z } from 'zod'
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
