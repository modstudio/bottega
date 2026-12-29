// concern: migration drop decisions
/** Classifies the counts of rows that still need a pending local migration's drops. */

import { z } from 'zod'

const remedySchema = z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('command'), argv: z.array(z.string()).min(1) }),
  z.object({ kind: z.literal('edit'), text: z.string().trim().min(1) }),
])

const target = z.string().regex(/^[a-z_][a-z_0-9]*(?:\.[a-z_][a-z_0-9]*)?$/i)
const rebuiltDropSchema = z.strictObject({
  target: target.refine((name) => !name.includes('.')),
  rebuilt: z.literal(true),
})
const liveDropSchema = z.strictObject({
  target,
  live: z.string().trim().min(1),
  clearedBy: remedySchema,
})

export const migrationDropsSchema = z.array(z.union([liveDropSchema, rebuiltDropSchema]))
export type MigrationDrop = z.infer<typeof migrationDropsSchema>[number]

const dropResultSchema = z
  .object({
    migration: z.string().min(1),
    target,
    state: z.enum(['clear', 'blocked', 'undecided']),
    count: z.number().int().nonnegative().nullable(),
    remedy: remedySchema.nullable(),
  })
  .refine(({ state, count, remedy }) => {
    if (state === 'clear') return count === 0
    if (!remedy) return false
    return state === 'undecided' ? count === null : count !== null && count > 0
  })

export const migrationDropReportSchema = z.object({
  schemaVersion: z.literal(1),
  drops: z.array(dropResultSchema),
})
export type MigrationDropResult = z.infer<typeof dropResultSchema>

export function decideMigrationDrop(
  migration: string,
  drop: MigrationDrop,
  count: number | null,
): MigrationDropResult {
  if ('rebuilt' in drop)
    return { migration, target: drop.target, state: 'clear', count: 0, remedy: null }
  return {
    migration,
    target: drop.target,
    state: count === null ? 'undecided' : count > 0 ? 'blocked' : 'clear',
    count,
    remedy: drop.clearedBy,
  }
}
