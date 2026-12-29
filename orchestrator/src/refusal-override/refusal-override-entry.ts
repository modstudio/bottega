// concern: refusal-override entry
/** Installs a command's leading override flags. Knows which store handle can prove a ruling; must not know which refusal site consumes the pass. */
import type { Database } from 'bun:sqlite'
import { existsSync } from 'node:fs'
import { DB_PATH, db, openReadOnlyDatabase } from '../database/db.ts'
import { storeMigrationState } from '../database/migrations.ts'
import { applyOverrideFlags } from './refusal-override-pass.ts'
import type { OverrideFlags } from './refusal-override-request.ts'
import { readStoredPermissionLists } from './refusal-override-rules.ts'

/**
 * A read-only handle on a store with pending migrations, or null when the ordinary handle serves.
 * The ordinary handle refuses such a store, which is the state a migration override exists for.
 */
export function behindStoreReader(path = DB_PATH): Database | null {
  if (!existsSync(path)) return null
  const reader = openReadOnlyDatabase(path)
  if (storeMigrationState(reader) === 'behind') return reader
  reader.close()
  return null
}

export async function applyCommandOverrideFlags(flags: OverrideFlags): Promise<void> {
  let reader: Database | null = null
  try {
    await applyOverrideFlags(
      flags,
      () => {
        reader = behindStoreReader()
        return reader ?? db()
      },
      readStoredPermissionLists,
    )
  } finally {
    ;(reader as Database | null)?.close()
  }
}
