// concern: bounded worktree directory observation
/** Reads the newest modification time without following child symlinks. */

import type { Dirent } from 'node:fs'
import { lstatSync, readdirSync } from 'node:fs'
import { join } from 'node:path'

const DIRECTORY_TREE_ENTRY_LIMIT = 10_000
const SKIPPED_DIRECTORIES = new Set(['node_modules', 'vendor', '.git'])

export type DirectoryTreeInspection = {
  modifiedMs: number
  reason: string | null
  entryLimitReached: boolean
}

export function inspectDirectoryTree(path: string): DirectoryTreeInspection {
  const pending = [path]
  let modifiedMs = 0
  let inspected = 0
  while (pending.length) {
    const current = pending.pop()!
    let entries: Dirent[]
    try {
      const metadata = lstatSync(current)
      modifiedMs = Math.max(modifiedMs, metadata.mtimeMs)
      if (metadata.isSymbolicLink() || !metadata.isDirectory()) continue
      entries = readdirSync(current, { withFileTypes: true })
    } catch (error) {
      return {
        modifiedMs,
        reason: `${current} cannot be inspected: ${String((error as Error).message ?? error)}`,
        entryLimitReached: false,
      }
    }
    inspected += entries.length
    if (inspected > DIRECTORY_TREE_ENTRY_LIMIT)
      return { modifiedMs, reason: null, entryLimitReached: true }
    for (const entry of entries) {
      if (entry.isDirectory() && SKIPPED_DIRECTORIES.has(entry.name)) continue
      pending.push(join(current, entry.name))
    }
  }
  return { modifiedMs, reason: null, entryLimitReached: false }
}
