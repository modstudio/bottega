/** Loads one space's hosted catalogue for a read without updating the installed cache. */
import { Database } from 'bun:sqlite'
import { applyMigrations } from '../database/migrations.ts'
import type { RecordCatalogueStream } from './record-cache-catalogues.ts'
import { pullLensCatalogue } from './record-cache-lens.ts'
import { pullPortCatalogue } from './record-cache-port.ts'
import { pullWorkflowCatalogue } from './record-cache-workflow.ts'

let emptyCatalogueStore: Uint8Array | undefined

function openCatalogueStore(): Database {
  if (!emptyCatalogueStore) {
    using database = new Database(':memory:')
    applyMigrations(database)
    emptyCatalogueStore = database.serialize()
  }
  return Database.deserialize(emptyCatalogueStore)
}

export async function readLiveCatalogue<T>(
  family: RecordCatalogueStream,
  space: { spaceId: string; slug: string },
  read: (database: Database, spaceId: string) => T | Promise<T>,
): Promise<T> {
  using database = openCatalogueStore()
  try {
    const spaces = [space.spaceId]
    if (family === 'lens') await pullLensCatalogue(database, spaces, ['lens', 'lens_profile'])
    else {
      const pulled = await (family === 'workflow'
        ? pullWorkflowCatalogue(database, spaces)
        : pullPortCatalogue(database, spaces, ['port_doctrine']))
      if (!pulled.completedSpaces.has(space.spaceId))
        throw new Error('the hosted catalogue refers to a missing parent')
    }
  } catch (cause) {
    const detail = cause instanceof Error ? cause.message : String(cause)
    throw new Error(`could not read the ${family} catalogue in space ${space.slug}: ${detail}`, {
      cause,
    })
  }
  return await read(database, space.spaceId)
}
