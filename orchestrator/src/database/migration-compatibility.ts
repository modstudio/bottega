// concern: database migration compatibility
/** Decides whether a process may keep its open store handle after the journal advances. */

import { type MigrationDrop, migrationDropsSchema } from './migration-drop-decision.ts'

export type InFlightMigrationCompatibility = 'additive' | 'incompatible'

export type MigrationJournalEntry = {
  idx: number
  when: number
  tag: string
  compatibility?: string
  drops?: MigrationDrop[]
}

export type MigrationJournalEntryWithHash = MigrationJournalEntry & { hash: string }

const LAST_LEGACY_COMPATIBILITY_OPTIONAL_INDEX = 180

export type InFlightMigrationDecision =
  | { action: 'keep-going' }
  | { action: 'fail'; reason: string }

export function decideInFlightMigration(input: {
  processJournalVersion: number
  storeVersion: number
  migrationCompatibility: InFlightMigrationCompatibility
}): InFlightMigrationDecision {
  if (input.storeVersion === input.processJournalVersion) return { action: 'keep-going' }
  if (
    input.storeVersion > input.processJournalVersion &&
    input.migrationCompatibility === 'additive'
  ) {
    return { action: 'keep-going' }
  }
  return {
    action: 'fail',
    reason:
      `store migrated from version ${input.processJournalVersion} to ${input.storeVersion} past this process's version; ` +
      `restart this process, and re-dispatch any run it was coordinating`,
  }
}

export function validatedMigrationJournalEntries(entries: unknown): MigrationJournalEntry[] {
  if (!Array.isArray(entries)) throw new Error('migration journal has no entries array')
  for (const [position, value] of entries.entries()) {
    const entry = value as Partial<MigrationJournalEntry>
    if (entry.drops !== undefined) {
      const drops = migrationDropsSchema.safeParse(entry.drops)
      if (
        !drops.success ||
        new Set(drops.data.map((drop) => drop.target.toLowerCase())).size !== drops.data.length
      ) {
        throw new Error(
          `invalid migration drops for ${entry.tag ?? `entry ${position}`}: declare each target once with a live count and remedy or a table rebuild`,
        )
      }
    }
    if (entry.idx !== position) {
      throw new Error(
        `invalid migration journal index for ${entry.tag ?? `entry ${position}`}: expected ${position}, got ${String(entry.idx)}`,
      )
    }
    if (
      entry.compatibility !== undefined &&
      (typeof entry.compatibility !== 'string' || entry.compatibility.length === 0)
    ) {
      throw new Error(
        `invalid migration compatibility for ${entry.tag ?? `entry ${position}`}: expected a non-empty string`,
      )
    }
    if (position > LAST_LEGACY_COMPATIBILITY_OPTIONAL_INDEX && entry.compatibility === undefined) {
      throw new Error(
        `migration ${entry.tag ?? `entry ${position}`} must declare compatibility as 'additive' or 'fenced'`,
      )
    }
  }
  return entries as MigrationJournalEntry[]
}

/** An unmarked or unavailable entry makes the whole in-flight range incompatible. */
export function inFlightMigrationCompatibility(
  entries: MigrationJournalEntry[],
  processJournalVersion: number,
  storeVersion: number,
): InFlightMigrationCompatibility {
  return inFlightAppliedMigrationCompatibility(
    entries.map((entry) => entry.compatibility ?? null),
    processJournalVersion,
    storeVersion,
  )
}

/** An unmarked, unavailable, or non-additive applied row makes the range incompatible. */
export function inFlightAppliedMigrationCompatibility(
  compatibilities: Array<string | null>,
  processJournalVersion: number,
  storeVersion: number,
): InFlightMigrationCompatibility {
  if (storeVersion <= processJournalVersion) return 'incompatible'
  const changed = compatibilities.slice(processJournalVersion, storeVersion)
  if (
    changed.length !== storeVersion - processJournalVersion ||
    changed.some((compatibility) => compatibility !== 'additive')
  ) {
    return 'incompatible'
  }
  return 'additive'
}
