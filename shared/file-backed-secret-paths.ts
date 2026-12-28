import { randomUUID } from 'node:crypto'
import {
  chmodSync,
  linkSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  type Stats,
  statSync,
  writeFileSync,
} from 'node:fs'
import { dirname, join } from 'node:path'
import {
  type ConfigEnvironment,
  configSecretStagingDirectory,
  machineKeyFilePath,
  machineSigningKeyFilePath,
  recordMachineKeyFilePath,
  revokedMachineKeyDirectory,
} from './config-directory.ts'
import { pidAlive } from './process-identity.ts'
import { refusal, renderRefusal } from './refusal.ts'
import {
  ensureOwnedPrivateDirectory,
  hubLoginTokenDirectory,
  recordSessionDirectory,
} from './state-directory.ts'

/** Every path that may hold a secret in a file; directories are denied whole, staging included. */
export function fileBackedSecretPaths(environment: ConfigEnvironment): string[] {
  return [
    hubLoginTokenDirectory(environment),
    machineKeyFilePath(environment),
    machineSigningKeyFilePath(environment),
    recordMachineKeyFilePath(environment),
    revokedMachineKeyDirectory(environment),
    configSecretStagingDirectory(environment),
    recordSessionDirectory(environment),
  ]
}

/** Read a file-held secret, or null when absent; refuse anything but an owner-only regular file. */
export function readOwnerOnlySecretFile(path: string, noun: string): string | null {
  let stat: Stats
  try {
    stat = statSync(path)
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null
    throw error
  }
  if (!stat.isFile() || (stat.mode & 0o077) !== 0) {
    throw new Error(
      renderRefusal(
        refusal(
          'secret-file.permissions-too-wide',
          `refusing ${noun} ${path}: file permissions must be no wider than 0600`,
          {
            kind: 'edit',
            text: `make ${path} a regular file owned by this user with mode 0600, for example chmod 600 ${path}`,
          },
        ),
      ),
    )
  }
  return readFileSync(path, 'utf8')
}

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
