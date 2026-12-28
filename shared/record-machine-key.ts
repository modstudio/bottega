// concern: hosted record machine API key storage
/** Stores the machine credential minted by approval. Must not know record routes or join phases. */

import { rmSync } from 'node:fs'
import { PLATFORM_NAME } from './brand.ts'
import { type ConfigEnvironment, recordMachineKeyFilePath } from './config-directory.ts'
import { readOwnerOnlySecretFile } from './file-backed-secret-paths.ts'
import { decideKeyStore } from './key-store.ts'
import type { Keystore } from './key-store-constants.ts'
import {
  deleteKeychainItem,
  readKeychainItem,
  type SecurityRunner,
  writeKeychainItem,
} from './keychain.ts'
import { refusal, renderRefusal } from './refusal.ts'
import { writeConfigSecretFile } from './secret-file-staging.ts'

const SERVICE = `${PLATFORM_NAME}-record-machine-key`
const ACCOUNT = 'machine'

export function readRecordMachineKey(
  environment: ConfigEnvironment = process.env,
  runner?: SecurityRunner,
  store?: Keystore,
): string | null {
  const value =
    (store ?? decideKeyStore(environment)) === 'file'
      ? readOwnerOnlySecretFile(recordMachineKeyFilePath(environment), 'record machine key')
      : readKeychainItem(SERVICE, ACCOUNT, runner, store !== undefined)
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
  const store = decideKeyStore(environment)
  if (store === 'file')
    writeConfigSecretFile(recordMachineKeyFilePath(environment), key, environment, true)
  else writeKeychainItem(SERVICE, ACCOUNT, key, runner)
}

export function clearRecordMachineKey(
  environment: ConfigEnvironment = process.env,
  runner?: SecurityRunner,
): void {
  writeRecordMachineKeyToStore(null, decideKeyStore(environment), environment, runner)
}

export function writeRecordMachineKeyToStore(
  key: string | null,
  store: Keystore,
  environment: ConfigEnvironment,
  runner?: SecurityRunner,
): void {
  if (store === 'file') {
    const path = recordMachineKeyFilePath(environment)
    if (key === null) rmSync(path, { force: true })
    else writeConfigSecretFile(path, key, environment)
  } else if (key === null) deleteKeychainItem(SERVICE, ACCOUNT, runner)
  else writeKeychainItem(SERVICE, ACCOUNT, key, runner)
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
