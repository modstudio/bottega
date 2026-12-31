// concern: task shape complete reads
/** Keeps when each project's last complete shape read started, in one machine-local file. Decides nothing. */
import { mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { z } from 'zod'
import { concernStateDirectory, type StateEnvironment } from '../../shared/state-directory.ts'
import type { CompleteReads } from './task-shape-range.ts'

const stamp = z.iso.datetime().optional()
const completeReads = z.record(z.string(), z.object({ open: stamp, closed: stamp }))

const readsPath = (env: StateEnvironment): string =>
  join(concernStateDirectory('hub', env), 'task-shape-reads.json')

export function readCompleteReads(env: StateEnvironment): CompleteReads {
  const path = readsPath(env)
  try {
    return completeReads.parse(JSON.parse(readFileSync(path, 'utf8')))
  } catch (cause) {
    if ((cause as NodeJS.ErrnoException).code === 'ENOENT') return {}
    throw new Error(
      `the last complete task shape reads in ${path} could not be read; delete that file to start again from 30 days`,
      { cause },
    )
  }
}

/** Returns why nothing was saved, so a finished count is still printed. */
export function writeCompleteReads(env: StateEnvironment, reads: CompleteReads): string | null {
  const path = readsPath(env)
  try {
    mkdirSync(concernStateDirectory('hub', env), { recursive: true, mode: 0o700 })
    const temporary = `${path}.${process.pid}`
    writeFileSync(temporary, `${JSON.stringify(reads)}\n`, { mode: 0o600 })
    renameSync(temporary, path)
    return null
  } catch (cause) {
    const code = (cause as NodeJS.ErrnoException).code ?? 'write failed'
    return `this complete read was not saved (${code}); make ${path} writable so the next run can reach back to it`
  }
}
