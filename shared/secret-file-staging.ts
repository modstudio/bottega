// concern: secret-file-staging
/** Writes owner-only secret files through private staging and reclaims abandoned writes. */

import { randomUUID } from 'node:crypto'
import {
  chmodSync,
  linkSync,
  mkdirSync,
  readdirSync,
  renameSync,
  rmSync,
  writeFileSync,
} from 'node:fs'
import { dirname, join } from 'node:path'
import { type ConfigEnvironment, configSecretStagingDirectory } from './config-directory.ts'
import { pidAlive } from './process-identity.ts'
import { ensureOwnedPrivateDirectory, recordSessionDirectory } from './state-directory.ts'

const STAGED_SECRET_NAME = /^\.secret-([1-9][0-9]*)-[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/

export function prepareSecretStagingDirectories(environment: ConfigEnvironment): string[] {
  return [
    ensureOwnedPrivateDirectory(configSecretStagingDirectory(environment), 'config secret staging'),
    ensureOwnedPrivateDirectory(recordSessionDirectory(environment), 'record session'),
  ]
}

/** Remove staged files from dead writers without disturbing a concurrent live write. */
export function reclaimAbandonedSecretStaging(environment: ConfigEnvironment): void {
  for (const directory of prepareSecretStagingDirectories(environment)) {
    for (const entry of readdirSync(directory, { withFileTypes: true })) {
      if (!entry.isFile()) continue
      const pid = Number(STAGED_SECRET_NAME.exec(entry.name)?.[1])
      if (!Number.isSafeInteger(pid) || pidAlive(pid)) continue
      rmSync(join(directory, entry.name), { force: true })
    }
  }
}

export function writeConfigSecretFile(
  path: string,
  value: string,
  environment: ConfigEnvironment,
  exclusive = false,
): void {
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 })
  writeOwnerOnlySecretFile(path, value, configSecretStagingDirectory(environment), exclusive)
}

export function writeOwnerOnlySecretFile(
  path: string,
  value: string,
  staging = dirname(path),
  exclusive = false,
): void {
  const directory = ensureOwnedPrivateDirectory(staging, 'secret staging')
  const temporary = join(directory, `.secret-${process.pid}-${randomUUID()}`)
  try {
    writeFileSync(temporary, value, { mode: 0o600, flag: 'wx' })
    chmodSync(temporary, 0o600)
    if (exclusive) linkSync(temporary, path)
    else renameSync(temporary, path)
  } finally {
    rmSync(temporary, { force: true })
  }
}
