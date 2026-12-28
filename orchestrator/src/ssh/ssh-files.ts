// concern: local SSH configuration file transaction
/** Snapshots and atomically replaces file contents while retaining symlinks. */

import {
  chmodSync,
  linkSync,
  lstatSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs'
import { dirname, join } from 'node:path'
import { PLATFORM_SLUG } from '../../../shared/brand.ts'

type Snapshot = {
  path: string
  target: string
  text: string
  mode: number | null
}

type Change = Snapshot & { next: string; backup?: boolean; ownerOnly?: boolean }

function missing(error: unknown): boolean {
  return (error as NodeJS.ErrnoException).code === 'ENOENT'
}

export function snapshotSshFile(path: string): Snapshot {
  try {
    lstatSync(path)
  } catch (error) {
    if (!missing(error)) throw error
    return { path, target: path, text: '', mode: null }
  }
  const target = realpathSync(path)
  const stat = statSync(target)
  if (!stat.isFile() || stat.uid !== process.getuid?.()) {
    throw new Error(`${path}: expected a regular file owned by the current user`)
  }
  return { path, target, text: readFileSync(target).toString('latin1'), mode: stat.mode & 0o7777 }
}

function withStagedFile(
  target: string,
  text: string,
  mode: number,
  apply: (temporary: string) => void,
): void {
  const directory = mkdtempSync(join(dirname(target), `.${PLATFORM_SLUG}-ssh-`))
  const temporary = join(directory, 'replacement')
  try {
    writeFileSync(temporary, Buffer.from(text, 'latin1'), { mode: 0o600 })
    chmodSync(temporary, mode)
    apply(temporary)
  } finally {
    rmSync(directory, { recursive: true, force: true })
  }
}

function replace(target: string, text: string, mode: number): void {
  withStagedFile(target, text, mode, (temporary) => renameSync(temporary, target))
}

function backup(change: Change): void {
  if (!change.backup || change.mode === null || change.text === change.next) return
  try {
    const path = `${change.path}.${PLATFORM_SLUG}-backup`
    try {
      lstatSync(path)
      return
    } catch (error) {
      if (!missing(error)) throw error
    }
    withStagedFile(path, change.text, 0o600, (temporary) => linkSync(temporary, path))
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error
  }
}

function applyChange(change: Change, undo: Array<() => void>): void {
  const { mode, target, text, next } = change
  const nextMode = change.ownerOnly ? 0o600 : (mode ?? 0o600)
  if (mode !== null && text === next) {
    if (mode !== nextMode) {
      chmodSync(target, nextMode)
      undo.push(() => chmodSync(target, mode))
    }
    return
  }
  replace(target, next, nextMode)
  undo.push(() => (mode === null ? rmSync(target) : replace(target, text, mode)))
}

export function writeSshFiles(changes: readonly Change[]): void {
  if (new Set(changes.map(({ target }) => target)).size !== changes.length) {
    throw new Error('SSH configuration paths share a file target')
  }
  for (const change of changes) backup(change)
  const undo: Array<() => void> = []
  try {
    for (const change of changes) applyChange(change, undo)
  } catch (error) {
    const failures: string[] = []
    for (const restore of undo.reverse()) {
      try {
        restore()
      } catch (rollbackError) {
        failures.push(String(rollbackError))
      }
    }
    if (failures.length)
      throw new Error(`${String(error)}. SSH rollback failed: ${failures.join(', ')}`)
    throw error
  }
}
