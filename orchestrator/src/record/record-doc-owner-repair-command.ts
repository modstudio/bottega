// concern: record-doc-owner-repair-command
/** Thin command adapter for the hosted legacy document owner repair. */

import type { Database } from 'bun:sqlite'
import { openReadOnlyDatabase } from '../database/db.ts'
import { type DocOwnerRepairDependencies, repairDocOwners } from './record-doc-owner-repair.ts'

export async function recordDocOwnersRepairCommand(
  input: { write: boolean; only: readonly string[] },
  presentation: { log(value: string): void; exitCode?(code: number): void },
  database?: Database,
  dependencies?: DocOwnerRepairDependencies,
): Promise<void> {
  const owned = database === undefined
  const local = database ?? openReadOnlyDatabase()
  try {
    const result = await repairDocOwners(input, presentation, local, dependencies)
    presentation.exitCode?.(result.exitCode)
  } finally {
    if (owned) local.close()
  }
}
