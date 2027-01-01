import { z } from 'zod'

const nullText = z.string().nullable()
const count = z.number().int().nonnegative()

export const collectionLeaseSchema = z.object({
  free: z.boolean(),
  holder: nullText,
  since: z.number().nullable(),
  age: z.number().nullable(),
  until: z.number().nullable(),
  watcher: z.object({ holder: z.string(), ageSeconds: z.number() }).nullable(),
  revision: z.object({ current: z.boolean(), startedAt: z.string() }).nullable(),
  expectedCollectors: z.array(z.string().min(1)).min(1),
  skippedCollectors: z.array(z.object({ project: z.string().min(1), reason: z.string().min(1) })),
})

const quarantineFields = {
  quarantinedRows: count,
  oldestQuarantinedRow: z
    .object({
      table: z.string(),
      constraintError: z.string(),
      firstQuarantinedAt: z.string(),
    })
    .nullable(),
}

const collectorLegSchema = z.object({
  source: z.string(),
  status: z.enum(['current', 'failing', 'stale', 'unreadable']),
  lastSuccessAt: nullText,
  lastError: nullText,
  lastErrorAt: nullText,
  failingSince: nullText,
  ageMs: z.number().nullable(),
  consecutiveFailures: count.optional(),
})

const hostedChangeCollectorLegSchema = collectorLegSchema.extend({
  source: z.literal('hosted changes'),
  ...quarantineFields,
})
const otherCollectorLegSchema = collectorLegSchema
  .extend({ quarantinedRows: z.never().optional(), oldestQuarantinedRow: z.never().optional() })
  .refine(({ source }) => source !== 'hosted changes')

export const collectorLegsSchema = z.array(
  z.union([hostedChangeCollectorLegSchema, otherCollectorLegSchema]),
)
export type CollectionLease = z.infer<typeof collectionLeaseSchema>
export type CollectorLeg = z.infer<typeof collectorLegsSchema>[number]
