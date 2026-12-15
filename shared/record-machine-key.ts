// concern: hosted record machine API key storage
/** Stores the machine credential minted by approval. Must not know record routes or join phases. */

import { chmodSync, mkdirSync, rmSync, writeFileSync } from 'node:fs'
import { PLATFORM_NAME } from './brand.ts'
import {
  type ConfigEnvironment,
  recordMachineKeyFilePath,
  resolveConfigRoot,
} from './config-directory.ts'
import { readOwnerOnlySecretFile } from './file-backed-secret-paths.ts'
import { decideKeyStore } from './key-store.ts'
import {
  deleteKeychainItem,
  readKeychainItem,
  type SecurityRunner,
  writeKeychainItem,
} from './keychain.ts'
import { refusal, renderRefusal } from './refusal.ts'

const SERVICE = `${PLATFORM_NAME}-record-machine-key`
const ACCOUNT = 'machine'

function useFile(environment: ConfigEnvironment): boolean {
  return decideKeyStore(environment) === 'file'
}

export function readRecordMachineKey(
  environment: ConfigEnvironment = process.env,
  runner?: SecurityRunner,
): string | null {
  const value = useFile(environment)
    ? readOwnerOnlySecretFile(recordMachineKeyFilePath(environment), 'record machine key')
    : readKeychainItem(SERVICE, ACCOUNT, runner)
  return value?.trim() || null
}

export function writeRecordMachineKey(
  key: string,
  environment: ConfigEnvironment = process.env,
  runner?: SecurityRunner,
): void {
  if (!key.trim())
    throw new Error(
      renderRefusal(
        refusal('record-machine-key.empty', 'refusing to store an empty record machine key', {
          kind: 'edit',
          text: 'pass the non-empty record machine key that approval minted',
        }),
      ),
    )
  if (readRecordMachineKey(environment, runner))
    throw new Error(
      renderRefusal(
        refusal(
          'record-machine-key.already-exists',
          'record machine key already exists; refusing to overwrite it',
          {
            kind: 'edit',
            text: 'keep the existing record machine key, or rotate it deliberately by calling replaceRecordMachineKey with the new key',
          },
        ),
      ),
    )
  if (!useFile(environment)) {
    writeKeychainItem(SERVICE, ACCOUNT, key, runner)
    return
  }
  const directory = resolveConfigRoot(environment)
  mkdirSync(directory, { recursive: true, mode: 0o700 })
  const path = recordMachineKeyFilePath(environment)
  writeFileSync(path, key, { mode: 0o600, flag: 'wx' })
  chmodSync(path, 0o600)
}

export function clearRecordMachineKey(
  environment: ConfigEnvironment = process.env,
  runner?: SecurityRunner,
): void {
  if (useFile(environment)) rmSync(recordMachineKeyFilePath(environment), { force: true })
  else deleteKeychainItem(SERVICE, ACCOUNT, runner)
}

export function replaceRecordMachineKey(
  key: string,
  environment: ConfigEnvironment = process.env,
  runner?: SecurityRunner,
): void {
  clearRecordMachineKey(environment, runner)
  writeRecordMachineKey(key, environment, runner)
  if (readRecordMachineKey(environment, runner) !== key)
    throw new Error('record machine key verification failed: the stored key did not match')
}
