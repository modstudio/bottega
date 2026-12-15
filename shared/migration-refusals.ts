// concern: migration-refusals
/** Knows the refusals that hub and orchestrator migrations share, one builder and one code per condition; it must not know either store, journal files or SQL. */
import { type Refusal, refusal } from './refusal.ts'

const JOURNAL_WHEN_ORDER = 'migration journal when values must be strictly increasing'

/** The refusal for a migration journal whose when values do not strictly increase. */
export function journalWhenOrderRefusal(
  previous: { tag: string; when: number },
  current: { tag: string; when: number },
): Refusal {
  return refusal(
    'migration.journal-when-order',
    `refusing to load a migration journal whose when values are not strictly increasing\n` +
      `${previous.tag}@${previous.when} then ${current.tag}@${current.when}`,
    {
      kind: 'edit',
      text: `edit the journal so every entry's when is greater than the one before it (${JOURNAL_WHEN_ORDER})`,
    },
  )
}

/** The refusal for an existing store whose schema does not match the migration baseline. */
export function baselineMismatchRefusal(
  storedHash: string,
  expectedHash: string,
  inventoryDiff: string,
): Refusal {
  return refusal(
    'migration.baseline-mismatch',
    `refusing to adopt migration baseline: the existing store does not match it\n` +
      `stored hash: ${storedHash}\nexpected hash: ${expectedHash}\n${inventoryDiff}`,
    {
      kind: 'edit',
      text: "back up the store and run the old binary's open once",
    },
  )
}
