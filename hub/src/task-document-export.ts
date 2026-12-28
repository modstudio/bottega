// concern: task document export
/** Writes documents to an empty directory, one file each with a hash of its body. Reads no store. */
import { createHash } from 'node:crypto'
import { mkdirSync, readdirSync, statSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { PLATFORM_SLUG } from '../../shared/brand.ts'
import type { TaskDocumentRecord } from './task-document-types.ts'

function assertEmptyDirectory(directory: string): void {
  const found = statSync(directory, { throwIfNoEntry: false })
  if (!found) return
  if (found.isDirectory() && !readdirSync(directory).length) return
  throw new Error(
    `${directory} is not an empty directory, so nothing was exported; run \`${PLATFORM_SLUG} task doc export <directory>\` with an empty or new directory`,
  )
}

/** The directory is judged before the documents are read, and written only after all are read. */
export async function exportTaskDocuments(
  directory: string,
  read: () => Promise<TaskDocumentRecord[]>,
): Promise<number> {
  assertEmptyDirectory(directory)
  const documents = await read()
  mkdirSync(directory, { recursive: true })
  for (const document of documents) {
    const key = document.task_key.replace(/[^A-Za-z0-9_-]/g, '_')
    const file = join(directory, `${key}-${document.number ?? 'unnumbered'}-${document.id}.json`)
    const body_sha256 = createHash('sha256').update(document.body, 'utf8').digest('hex')
    writeFileSync(file, `${JSON.stringify({ ...document, body_sha256 }, null, 2)}\n`, {
      flag: 'wx',
    })
  }
  return documents.length
}
