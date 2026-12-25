// concern: pure run residue classification
/** Knows which reported paths remain outside every run-owned root after teardown. */

import { isAbsolute } from 'node:path'
import { isPathInside } from './path-inside.ts'

export type RunResidue = { path: string; reason: string }

export type RunResidueRoots = {
  tree: string | null
  scratch: string
  runtimeDir: string
  stateDirectory: string
}

function notFound(error: unknown): boolean {
  return Boolean(
    error && typeof error === 'object' && (error as NodeJS.ErrnoException).code === 'ENOENT',
  )
}

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

/** Keep reported absolute paths that remain outside every owned root after teardown. */
export function residueOutsideRoots(
  paths: readonly string[],
  exists: (path: string) => boolean,
  roots: RunResidueRoots,
): RunResidue[] {
  const residue: RunResidue[] = []
  for (const path of paths) {
    if (!isAbsolute(path)) continue
    if (
      (roots.tree !== null && isPathInside(path, roots.tree)) ||
      isPathInside(path, roots.scratch) ||
      isPathInside(path, roots.runtimeDir) ||
      isPathInside(path, roots.stateDirectory)
    )
      continue
    try {
      if (exists(path)) residue.push({ path, reason: 'present after teardown' })
    } catch (error) {
      if (!notFound(error)) residue.push({ path, reason: `not removable: ${errorText(error)}` })
    }
  }
  return residue
}
