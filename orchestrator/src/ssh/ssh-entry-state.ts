// concern: accepted SSH host rollback state
/** Stores the last signature-passing version of each host outside the checkout. */

import { chmodSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import type { StateEnvironment } from '../../../shared/state-directory.ts'
import { resolveStateRoot } from '../../../shared/state-directory.ts'
import type { RememberedSshHost } from './ssh-entry.ts'

type RememberedEntries = Record<string, RememberedSshHost>

function statePath(env: StateEnvironment): string {
  return join(resolveStateRoot(env), 'ssh', 'accepted-hosts.json')
}

export function readRememberedSshHosts(env: StateEnvironment = process.env): RememberedEntries {
  try {
    const parsed = JSON.parse(readFileSync(statePath(env), 'utf8')) as unknown
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      throw new Error('contents must be an object')
    }
    return parsed as RememberedEntries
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
