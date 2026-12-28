// concern: accepted SSH host rollback state
/** Stores the last signature-passing version of each host outside the checkout. */

import { chmodSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { z } from 'zod'
import type { StateEnvironment } from '../../../shared/state-directory.ts'
import { resolveStateRoot } from '../../../shared/state-directory.ts'
import type { RememberedSshHost } from './ssh-entry.ts'

type RememberedEntries = Record<string, RememberedSshHost>
const rememberedEntriesSchema = z.record(
  z.string().uuid(),
  z
    .object({
      signedAt: z.number().int().nonnegative(),
      contentHash: z.string().regex(/^[A-Za-z0-9_-]{43}$/),
    })
    .strict(),
)

function statePath(env: StateEnvironment): string {
  return join(resolveStateRoot(env), 'ssh', 'accepted-hosts.json')
}

export function readRememberedSshHosts(env: StateEnvironment = process.env): RememberedEntries {
  try {
    return rememberedEntriesSchema.parse(JSON.parse(readFileSync(statePath(env), 'utf8')))
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return {}
    throw new Error(`cannot read remembered SSH host state: ${String((error as Error).message)}`)
  }
}

export function writeRememberedSshHosts(
  entries: RememberedEntries,
  env: StateEnvironment = process.env,
): void {
  const directory = join(resolveStateRoot(env), 'ssh')
  mkdirSync(directory, { recursive: true, mode: 0o700 })
  chmodSync(directory, 0o700)
  const path = statePath(env)
  const temporary = `${path}.tmp-${process.pid}`
  writeFileSync(temporary, `${JSON.stringify(entries, null, 2)}\n`, { flag: 'wx', mode: 0o600 })
  chmodSync(temporary, 0o600)
  renameSync(temporary, path)
  chmodSync(path, 0o600)
}
