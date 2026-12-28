import { createPrivateKey, createPublicKey } from 'node:crypto'
import { chmodSync, mkdirSync, renameSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { PLATFORM_NAME } from './brand.ts'
import {
  type ConfigEnvironment,
  machineKeyFilePath,
  revokedMachineKeyDirectory,
} from './config-directory.ts'
import { machineRecoverCommand } from './credential-machine-trust.ts'
import { readOwnerOnlySecretFile } from './file-backed-secret-paths.ts'
import { decideKeyStore } from './key-store.ts'
import type { Keystore } from './key-store-constants.ts'
import {
  decideKeychainBackend,
  deleteKeychainItem,
  keychainPlatform,
  readKeychainItem,
  type SecurityRunner,
  writeKeychainItem,
} from './keychain.ts'
import { machineKeyId } from './machine-key-id.ts'
import { refusal, renderRefusal } from './refusal.ts'
import type { MachineKeyPair } from './secret-envelope.ts'
import { writeConfigSecretFile } from './secret-file-staging.ts'

const SERVICE = `${PLATFORM_NAME}-machine-key`
const ACCOUNT = 'machine'
const PKCS8_PREFIX = Buffer.from('302e020100300506032b656e04220420', 'hex')

const MACHINE_KEY_RESTORE_REMEDY = `restore the machine key from a backup; replacing it makes a new machine identity, which only the user decides and enrolls with \`${machineRecoverCommand('<slug>')}\``

const privateKeyMalformed = () =>
  new Error(
    renderRefusal(
      refusal(
        'machine-key.private-key-malformed',
        'refusing machine key: private key is malformed',
        {
          kind: 'edit',
          text: MACHINE_KEY_RESTORE_REMEDY,
        },
      ),
    ),
  )

const machineKeyExists = () =>
  new Error(
    renderRefusal(
      refusal(
        'machine-key.already-exists',
        'machine key already exists; refusing to overwrite it',
        {
          kind: 'edit',
          text: `keep the existing machine key; replacing it makes a new machine identity, which only the user decides and enrolls with \`${machineRecoverCommand('<slug>')}\``,
        },
      ),
    ),
  )

const machineKeyNotInitialized = () =>
  new Error(
    renderRefusal(
      refusal(
        'machine-key.not-initialized',
        'machine key is not initialized; refusing to replace it',
        { kind: 'edit', text: MACHINE_KEY_RESTORE_REMEDY },
      ),
    ),
  )

function publicFromPrivate(privateKey: Uint8Array): Uint8Array {
  if (privateKey.length !== 32) throw privateKeyMalformed()
  try {
    const key = createPrivateKey({
      key: Buffer.concat([PKCS8_PREFIX, privateKey]),
      format: 'der',
      type: 'pkcs8',
    })
    const der = createPublicKey(key).export({ format: 'der', type: 'spki' })
    return new Uint8Array(der.subarray(der.length - 32))
  } catch {
    throw privateKeyMalformed()
  }
}

function decode(value: string): Uint8Array {
  const bytes = new Uint8Array(Buffer.from(value.trim(), 'base64url'))
  if (Buffer.from(bytes).toString('base64url') !== value.trim() || bytes.length !== 32) {
    throw new Error(
      renderRefusal(
        refusal(
          'machine-key.stored-value-malformed',
          'refusing machine key: stored value is malformed',
          { kind: 'edit', text: MACHINE_KEY_RESTORE_REMEDY },
        ),
      ),
    )
  }
  return bytes
}

export function decideMachineKeyStore(environment: ConfigEnvironment, platform: string): Keystore {
  const selected = decideKeyStore(environment)
  if (selected === 'file') return selected
  try {
    decideKeychainBackend(platform)
    return 'keychain'
  } catch {
    throw new Error(`machine key storage is unsupported on platform ${platform}`)
  }
}

function useFile(env: ConfigEnvironment): boolean {
  return decideMachineKeyStore(env, keychainPlatform()) === 'file'
}

export function readMachineKey(
  env: ConfigEnvironment = process.env,
  runner?: SecurityRunner,
  store?: Keystore,
): MachineKeyPair | null {
  let privateKey: Uint8Array
  if (store ? store === 'file' : useFile(env)) {
    const value = readOwnerOnlySecretFile(machineKeyFilePath(env), 'machine key')
    if (value === null) return null
    privateKey = decode(value)
  } else {
    const value = readKeychainItem(SERVICE, ACCOUNT, runner, store !== undefined)
    if (!value) return null
    privateKey = decode(value)
  }
  return { privateKey, publicKey: publicFromPrivate(privateKey) }
}

export function writeMachineKey(
  pair: MachineKeyPair,
  env: ConfigEnvironment = process.env,
  runner?: SecurityRunner,
  store?: Keystore,
): void {
  if (readMachineKey(env, runner, store)) throw machineKeyExists()
  const encoded = Buffer.from(pair.privateKey).toString('base64url')
  if (store ? store === 'file' : useFile(env)) {
    writeConfigSecretFile(machineKeyFilePath(env), `${encoded}\n`, env, true)
    return
  }
  writeKeychainItem(SERVICE, ACCOUNT, encoded, runner, store !== undefined)
}

export function clearMachineKeyFromStore(
  store: Keystore,
  env: ConfigEnvironment,
  runner?: SecurityRunner,
): void {
  if (store === 'file') rmSync(machineKeyFilePath(env), { force: true })
  else deleteKeychainItem(SERVICE, ACCOUNT, runner)
}

/** Moves a revoked identity into the backup directory and installs its replacement. */
export function replaceRevokedMachineKey(
  revokedKeyId: string,
  pair: MachineKeyPair,
  env: ConfigEnvironment = process.env,
  runner?: SecurityRunner,
): void {
  const existing = readMachineKey(env, runner)
  if (!existing) throw machineKeyNotInitialized()
  const encoded = Buffer.from(existing.privateKey).toString('base64url')
  if (useFile(env)) {
    const path = machineKeyFilePath(env)
    const backupDirectory = revokedMachineKeyDirectory(env)
    mkdirSync(backupDirectory, { recursive: true, mode: 0o700 })
    chmodSync(backupDirectory, 0o700)
    const backupPath = join(backupDirectory, revokedKeyId)
    renameSync(path, backupPath)
    chmodSync(backupPath, 0o600)
  } else {
    writeKeychainItem(SERVICE, `${ACCOUNT}.revoked-${revokedKeyId}`, encoded, runner)
    deleteKeychainItem(SERVICE, ACCOUNT, runner)
  }
  writeMachineKey(pair, env, runner)
}

export async function machineKeyInfo(pair: MachineKeyPair) {
  return { ...pair, keyId: await machineKeyId(pair.publicKey) }
}
