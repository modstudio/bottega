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

export const MIGRATION_DROP_REPORT_VERSION = 1

export const migrationDropReportSchema = z.object({
  schemaVersion: z.literal(MIGRATION_DROP_REPORT_VERSION),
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

export const MIGRATION_DROP_BLOCKED_EXIT = 76
export const MIGRATION_DROP_UNDECIDED_EXIT = 77

/** The dry run's exit code for a report; the updater accepts a report only with this code. */
export function migrationDropExitCode(drops: readonly MigrationDropResult[]): number {
  if (drops.some((drop) => drop.state === 'blocked')) return MIGRATION_DROP_BLOCKED_EXIT
  return drops.some((drop) => drop.state === 'undecided') ? MIGRATION_DROP_UNDECIDED_EXIT : 0
}

export function migrationDropKey(drop: MigrationDropResult): string {
  return JSON.stringify([drop.migration, drop.target])
}

/** Whether every drop of the entry about to apply is clear or already covered by a pass. */
export function entryDropsMayApply(
  entry: readonly MigrationDropResult[],
  covered: ReadonlySet<string>,
): boolean {
  return entry.every(
    (drop) =>
      drop.state === 'clear' || (drop.state === 'blocked' && covered.has(migrationDropKey(drop))),
  )
}

export type OutstandingDropDecision = {
  /** Every drop to report: the entry's own and those of later pending entries. */
  outstanding: MigrationDropResult[]
  /** The exact set one pass would cover, or null when no pass may cover this refusal. */
  passable: MigrationDropResult[] | null
}

/**
 * Rules on an entry that may not apply. One pass covers one migration run, so a drop found after
 * a pass was used is never passable, and an undecided drop of this entry never is.
 */
export function decideOutstandingDrops(
  entry: readonly MigrationDropResult[],
  later: readonly MigrationDropResult[],
  covered: ReadonlySet<string>,
): OutstandingDropDecision {
  const outstanding = [...entry, ...later].filter(
    (drop) => drop.state !== 'blocked' || !covered.has(migrationDropKey(drop)),
  )
  const blocked = outstanding.filter((drop) => drop.state === 'blocked')
  const refusesAnyway =
    covered.size > 0 || blocked.length === 0 || entry.some((drop) => drop.state === 'undecided')
  return { outstanding, passable: refusesAnyway ? null : blocked }
}
