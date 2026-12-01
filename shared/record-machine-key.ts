// concern: hosted record machine API key storage
/** Stores the machine credential minted by approval. Must not know record routes or join phases. */

import { chmodSync, mkdirSync, rmSync, writeFileSync } from 'node:fs'
import { PLATFORM_NAME } from './brand.ts'
import type { ConfigEnvironment } from './config-directory.ts'
import { readOwnerOnlySecretFile } from './file-backed-secret-paths.ts'
import { decideKeyStore } from './key-store.ts'
import {
  deleteKeychainItem,
  readKeychainItem,
  type SecurityRunner,
  writeKeychainItem,
} from './keychain.ts'
import { recordMachineKeyPath, recordSessionDirectory } from './state-directory.ts'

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
    ? readOwnerOnlySecretFile(recordMachineKeyPath(environment), 'record machine key')
    : readKeychainItem(SERVICE, ACCOUNT, runner)
  return value?.trim() || null
}

export function writeRecordMachineKey(
  key: string,
  environment: ConfigEnvironment = process.env,
  runner?: SecurityRunner,
): void {
  if (!key.trim()) throw new Error('refusing to store an empty record machine key')
  if (readRecordMachineKey(environment, runner))
    throw new Error('record machine key already exists; refusing to overwrite it')
  if (!useFile(environment)) {
    writeKeychainItem(SERVICE, ACCOUNT, key, runner)
    return
  }
  const directory = recordSessionDirectory(environment)
  mkdirSync(directory, { recursive: true, mode: 0o700 })
  const path = recordMachineKeyPath(environment)
  writeFileSync(path, key, { mode: 0o600, flag: 'wx' })
  chmodSync(path, 0o600)
}

export function clearRecordMachineKey(
  environment: ConfigEnvironment = process.env,
  runner?: SecurityRunner,
): void {
  if (useFile(environment)) rmSync(recordMachineKeyPath(environment), { force: true })
  else deleteKeychainItem(SERVICE, ACCOUNT, runner)
}
